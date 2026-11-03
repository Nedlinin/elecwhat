const heading = document.getElementById("heading");
const status = document.getElementById("status");
const retry = document.getElementById("retry");
const states = {
  connecting: ["Connecting", "Connecting to the application.", false],
  "still-connecting": [
    "Still connecting",
    "The application is taking longer to respond. You can keep waiting or retry.",
    true,
  ],
  offline: [
    "Unable to connect",
    "Check your connection. The application will retry automatically, or you can retry now.",
    true,
  ],
  crashed: ["Application stopped", "The application closed unexpectedly. Retry when you are ready.", true],
};
function update(value) {
  const state = states[value];
  if (!state) return;
  const wasDisabled = retry.disabled;
  [heading.textContent, status.textContent] = state;
  retry.disabled = !state[2];
  if (wasDisabled && !retry.disabled) retry.focus();
}
window.recovery.onStatus(update);
void window.recovery
  .state()
  .then(update)
  .catch(() => {});
retry.addEventListener("click", () => {
  retry.disabled = true;
  void window.recovery.retry().catch(() => {});
});
