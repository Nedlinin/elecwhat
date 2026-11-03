import { classifyDocument, isAppUrl } from "./web-policy.mjs";

export function retryInterval(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 2147483647 ? value : 15000;
}

// The committed document and the pending navigation are separate: Retry keeps the local page visible until commit.
export class Recovery {
  generation = 0;
  // Changes only when a main-frame document commits; navigation starts and aborts keep it.
  documentId = 0;
  document = "foreign";
  status = "connecting";
  pending = false;
  stopped = false;
  outage = false;
  retryTimer = null;
  deadline = null;
  expectedStart = null;

  constructor(contents, { configuredUrl, recoveryUrl, debugUrl, interval, notify = () => {}, retained = () => {} }) {
    if (!isAppUrl(configuredUrl)) throw new Error("Invalid application URL");
    this.contents = contents;
    this.configuredUrl = configuredUrl;
    this.recoveryUrl = recoveryUrl;
    this.debugUrl = debugUrl;
    this.interval = retryInterval(interval);
    this.notify = notify;
    this.retained = retained;
    this.listeners = {
      "did-start-navigation": (_event, url, inPlace, mainFrame) => {
        if (!mainFrame || inPlace || this.stopped) return;
        if (url === this.expectedStart) {
          this.expectedStart = null;
          return;
        }
        if (this.classify(url) !== "application" || (this.document === "recovery" && _event.initiator)) return;
        this.begin(url);
      },
      "did-frame-navigate": (_event, url, _code, _text, mainFrame) => {
        if (mainFrame) this.mainFrameCommitted(url);
      },
      "did-redirect-navigation": (_event, url, _inPlace, mainFrame) => {
        if (mainFrame && this.pending) this.target = url;
      },
      "did-fail-load": (_event, code, _description, url, mainFrame) => {
        if (mainFrame && code !== -3 && url === this.target) this.failed(this.generation);
      },
      "did-fail-provisional-load": (_event, code, _description, url, mainFrame) => {
        if (mainFrame && code === -3 && url === this.target) this.aborted(this.generation);
      },
      "did-stop-loading": () => this.aborted(this.generation),
      // Not prevented, so the page's beforeunload cancels the navigation; Electron may never settle its load.
      "will-prevent-unload": () => this.aborted(this.generation, true),
      "render-process-gone": () => {
        const recover =
          (this.document === "application" && this.status === null) ||
          (this.document === "recovery" && this.status !== "crashed");
        this.cancel();
        if (recover) void this.show("crashed");
      },
      destroyed: () => this.dispose(),
    };
    for (const [event, listener] of Object.entries(this.listeners)) contents.on(event, listener);
  }

  cancel() {
    ++this.generation;
    clearTimeout(this.retryTimer);
    clearTimeout(this.deadline);
    this.retryTimer = this.deadline = null;
    this.pending = false;
    this.expectedStart = null;
  }

  publish() {
    if (!this.stopped && this.document === "recovery") this.contents.send("recovery-status", this.status);
  }

  async show(status) {
    this.status = status;
    if (this.stopped) return false;
    this.expectedStart = this.recoveryUrl;
    try {
      await this.contents.loadURL(this.recoveryUrl);
      return !this.stopped && this.document === "recovery";
    } catch {
      // A broken packaged document must never start another recovery loop.
      return false;
    }
  }

  async start(initialUrl) {
    this.initialUrl = initialUrl;
    this.starting = true;
    const generation = this.generation;
    const loaded = await this.show("connecting");
    this.starting = false;
    if (loaded && !this.stopped && generation === this.generation) this.navigate(this.initialUrl);
  }

  begin(url) {
    this.cancel();
    this.target = url;
    this.pending = this.classify(url) === "application";
    if (this.pending && this.document === "recovery") {
      this.status = "connecting";
      this.publish();
      const generation = this.generation;
      this.deadline = setTimeout(() => {
        this.deadline = null;
        if (this.stopped || generation !== this.generation || !this.pending) return;
        this.status = "still-connecting";
        this.publish();
      }, 10000);
    }
  }

  navigate(url) {
    if (this.stopped || this.classify(url) !== "application") return;
    if (this.starting) {
      this.initialUrl = url;
      return;
    }
    this.begin(url);
    this.expectedStart = url;
    const generation = this.generation;
    this.contents.loadURL(url).catch((error) => {
      if (error?.code === "ERR_ABORTED" || error?.errno === -3) this.aborted(generation);
      else this.failed(generation);
    });
  }

  // An application navigation ended without a commit: the committed document is retained.
  aborted(generation, unloadCanceled = false) {
    if (this.stopped || generation !== this.generation || this.document !== "application") return;
    // A canceled unload may precede did-start-navigation (browser reloads); cancel only a tracked attempt.
    if (this.pending) this.cancel();
    else if (!unloadCanceled) return;
    this.retained();
  }

  retry() {
    if (this.stopped || !["offline", "crashed", "still-connecting"].includes(this.status)) return;
    if (this.pending && this.status !== "still-connecting") return;
    this.navigate(this.configuredUrl);
  }

  failed(generation) {
    if (this.stopped || generation !== this.generation || !this.pending) return;
    this.cancel();
    const current = this.generation;
    if (!this.outage) {
      this.outage = true;
      try {
        this.notify();
      } catch {
        // Desktop notification availability must not prevent local recovery.
      }
    }
    // Chromium may install an error document after did-fail-load; restore the packaged page on terminal failure.
    void this.show("offline").then((loaded) => {
      if (!loaded || this.stopped || current !== this.generation) return;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.retry();
      }, this.interval);
    });
  }

  classify(url) {
    return classifyDocument(url, this.recoveryUrl, this.debugUrl);
  }

  // Application main-frame commit is the success boundary, independent of subresource loading.
  mainFrameCommitted(url) {
    if (this.stopped) return;
    ++this.documentId;
    this.document = this.classify(url);
    if (this.document === "recovery") {
      this.contents.setZoomFactor(1);
      this.publish();
    } else {
      this.cancel();
      this.status = null;
      if (this.document === "application") this.outage = false;
    }
  }

  dispose() {
    this.cancel();
    this.stopped = true;
    for (const [event, listener] of Object.entries(this.listeners)) this.contents.removeListener(event, listener);
  }
}
