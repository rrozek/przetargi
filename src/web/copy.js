// Copy buttons on the landing and the panel (/copy.js, no inline script: CSP). A button sits right after the text it
// copies (`<pre>` or `<code>`); without this script the buttons stay hidden and the text stays selectable.
"use strict";
document.querySelectorAll("button.copy").forEach(btn => {
  const src = btn.previousElementSibling, label = btn.textContent;
  if (!src) return;
  btn.hidden = false;
  let timer;
  const show = text => { btn.textContent = text; clearTimeout(timer); timer = setTimeout(() => { btn.textContent = label; }, 2000); };
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(src.textContent.trim());
      show("Skopiowano");
    } catch {  // no clipboard access (old browser, http): select the text for Ctrl+C
      const range = document.createRange(); range.selectNodeContents(src);
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
      show("Zaznaczono: Ctrl+C");
    }
  });
});
