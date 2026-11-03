console.log("injected.js");

function ewDoWhatsappAction(whatsappAction) {
  if (ewDoWhatsappAction.wa == null) {
    // WhatsApp's private module loader may not exist yet (or ever).
    if (typeof importDefault === "function") {
      ewDoWhatsappAction.wa = importDefault("WAWebKeyboardRun");
    }
  }
  ewDoWhatsappAction.wa?.(whatsappAction);
}

async function ewSetupKeys(signal) {
  const keys = await window?.ipc?.stateGet("keys");
  // The layout map is optional (unsupported, unfocused or rejected); shortcuts work without it.
  let kMap;
  try {
    kMap = await navigator.keyboard?.getLayoutMap?.();
  } catch {
    // keep the unmapped digits
  }

  // "<modifiers from CSAM, possibly empty> <key>"; returns null for malformed bindings.
  function parseBinding(binding) {
    const match = /^([CSAM]*) (\S+)$/.exec(binding);
    if (!match) return null;
    const [, modifiers, key] = match;
    let mapped;
    // if key is digit, use correct key for other keyboard layouts (like azerty)
    if (key.length == 1 && key >= "0" && key <= "9") {
      mapped = kMap?.get?.(`Digit${key}`);
      console.debug("mapped", key, "to", mapped);
    }
    return {
      key: mapped ?? key,
      ctrlKey: modifiers.includes("C"),
      shiftKey: modifiers.includes("S"),
      altKey: modifiers.includes("A"),
      metaKey: modifiers.includes("M"),
    };
  }

  // A newer setup replaced this one while its asynchronous reads were pending.
  if (signal.aborted) return;
  const bindings = [];
  for (const [binding, effect] of Object.entries(keys ?? {})) {
    const parsed = parseBinding(binding);
    if (parsed) bindings.push([parsed, effect]);
    else console.warn("ignoring malformed key binding");
  }

  async function doAction(effect) {
    await {
      OPEN_NTH_CHAT: (effect) => openNthChat(effect.chatIndex),
      SLEEP: async (effect) => new Promise((resolve) => setTimeout(resolve, effect.duration)),
      IPC: async (effect) => window?.ipc?.[effect.method]?.(...(effect.args ?? [])),
    }[effect.action]?.(effect);
  }

  function openNthChat(chatIndex) {
    if (typeof require !== "function") return;
    doAction.WAWebCmd ??= require("WAWebCmd");
    doAction.WAWebChatCollection ??= require("WAWebChatCollection");

    let skip = 0;
    for (let i = 0; i <= chatIndex; i++) {
      while (doAction.WAWebChatCollection?.ChatCollection._models[i + skip]?.__x_archive) {
        skip++;
      }
    }
    const chat = doAction.WAWebChatCollection?.ChatCollection._models[chatIndex + skip] ?? null;

    if (chat !== null) {
      chat.chat = chat;
      doAction.WAWebCmd?.Cmd.openChatBottom(chat);
    }
  }

  async function executeEffect(effect) {
    if (typeof effect?.whatsappAction === "string") {
      ewDoWhatsappAction(effect.whatsappAction);
    } else if (typeof effect?.action === "string") {
      await doAction(effect);
    }
  }

  // single effect (dict) or array of effects
  async function executeEffects(effects) {
    const effectsArray = Array.isArray(effects) ? effects : [effects];

    for (let i = 0; i < effectsArray.length; i++) {
      console.log("executeEffect");
      await executeEffect(effectsArray[i]);
    }
  }

  addEventListener(
    "keydown",
    async (ev) => {
      for (const [parsed, effect] of bindings) {
        let match = true;
        for (let [k, v] of Object.entries(parsed)) {
          match &&= ev?.[k] == v;
        }
        if (match) {
          console.log("effect");
          await executeEffects(effect);
        }
      }
    },
    { signal },
  );
}

// Idempotent: a repeated call (live configuration change) removes the previous owned listeners first.
async function ewSetup() {
  console.log("ewSetup");
  ewSetup.controller?.abort();
  const controller = new AbortController();
  ewSetup.controller = controller;
  const { signal } = controller;
  try {
    await ewSetupKeys(signal);
  } catch {
    // Shortcuts are optional; Escape handling below must still register.
    console.warn("keyboard shortcuts unavailable");
  }

  if ((await window?.ipc?.stateGet("escToggle")) && !signal.aborted) {
    addEventListener(
      "keydown",
      (ev) => {
        if (ev.key === "Escape") {
          const chatOpen = document.getElementById("main");
          if (!chatOpen) {
            ev.preventDefault();
            ev.stopPropagation();
            console.log("esc: toggle window");
            window?.ipc?.windowToggle?.();
          }
        }
      },
      { capture: true, signal },
    );
  }
}

void ewSetup();

function ewCloseChat() {
  ewDoWhatsappAction("CLOSE_CHAT");
}
