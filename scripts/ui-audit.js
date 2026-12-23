// Layout audit for the FTD dashboard, run inside the page with `agent-browser eval "$(cat scripts/ui-audit.js)"`.
// Reports horizontal overflow, elements sticking out of the viewport, clipped text and the bounding
// boxes of the labelled settings cells so overlaps can be checked without looking at a screenshot.
(() => {
  const viewport = window.innerWidth;
  const sticky = [];
  const clipped = [];
  for (const el of document.querySelectorAll("body *")) {
    const box = el.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    // a table may scroll sideways inside its own wrapper; anything else must fit the viewport
    if (box.right > viewport + 1 && !el.closest(".overflow-x-auto")) {
      sticky.push(`${el.tagName.toLowerCase()} right=${Math.round(box.right)} "${(el.textContent || "").trim().slice(0, 24)}"`);
    }
    const style = getComputedStyle(el);
    if (el.children.length === 0 && (el.textContent || "").trim() && el.scrollWidth > el.clientWidth + 2 && style.overflowX === "visible") {
      clipped.push(`${el.tagName.toLowerCase()} "${(el.textContent || "").trim().slice(0, 24)}" ${el.scrollWidth}>${el.clientWidth}`);
    }
  }
  const cells = [...document.querySelectorAll("label")].map((label) => {
    const box = (label.closest("div") || label).getBoundingClientRect();
    return { text: (label.textContent || "").trim().slice(0, 28), left: Math.round(box.left), right: Math.round(box.right), top: Math.round(box.top), bottom: Math.round(box.bottom) };
  });
  return JSON.stringify({
    viewport,
    pageWidth: document.documentElement.scrollWidth,
    pageHeight: document.documentElement.scrollHeight,
    sticky: sticky.slice(0, 6),
    clipped: clipped.slice(0, 8),
    headings: [...document.querySelectorAll("main h2, main h3")].map((h) => h.textContent.trim()),
    buttons: document.querySelectorAll("main button").length,
    cells,
  });
})();
