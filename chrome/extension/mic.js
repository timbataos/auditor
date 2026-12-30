// Chrome only shows the microphone prompt on a visible extension page, so
// the offscreen recorder relies on the permission granted here.
const out = document.getElementById("out");
document.getElementById("ask").addEventListener("click", async () => {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    s.getTracks().forEach((t) => t.stop());
    out.className = "ok";
    out.textContent = "Done. You can close this tab and start recording from the Auditor button.";
  } catch (e) {
    out.className = "err";
    out.textContent = e.name === "NotAllowedError"
      ? "The microphone is blocked. Click the icon at the right of the address bar, allow the microphone, then try again."
      : `No microphone could be opened (${e.name}).`;
  }
});
