const API_URL = "/generate";

let currentProject = null;
let originalHTML = "";
let tempHTML = "";

let selectedElement = null;

/* ===============================
   GENERATE WEBSITE
================================ */
async function generateWebsite() {
  const input = document.getElementById("buildPrompt");
  const prompt = input.value.trim();

  if (!prompt) {
    alert("Enter prompt");
    return;
  }

  const overlay = document.getElementById("genOverlay");
  overlay.classList.add("active");

  try {
    const res = await fetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ prompt })
    });

    const data = await res.json();

    if (!data.success) {
      throw new Error(data.error);
    }

    currentProject = data;
    originalHTML = data.files[0].content;
    tempHTML = originalHTML;

    document.getElementById("promptStage").style.display = "none";
    document.getElementById("builderStage").style.display = "flex";

    loadPreview();

  } catch (err) {
    alert("Error: " + err.message);
  }

  overlay.classList.remove("active");
}

/* ===============================
   PREVIEW
================================ */
function loadPreview() {
  const iframe = document.getElementById("previewFrame");

  const blob = new Blob([tempHTML], { type: "text/html" });
  iframe.src = URL.createObjectURL(blob);

  iframe.onload = () => {
    const doc = iframe.contentDocument;

    doc.querySelectorAll("script").forEach(s => s.remove());

    doc.body.addEventListener("dblclick", (e) => {
      e.preventDefault();
      openEditor(e.target);
    });
  };
}

/* ===============================
   EDITOR
================================ */
function openEditor(el) {
  selectedElement = el;

  const text = prompt("Edit text:", el.innerText);

  if (text !== null) {
    el.innerText = text;

    const iframe = document.getElementById("previewFrame");
    tempHTML = iframe.contentDocument.documentElement.outerHTML;
  }
}

/* ===============================
   EVENTS
================================ */
document.addEventListener("DOMContentLoaded", () => {
  document.getElementById("generateBtn")
    ?.addEventListener("click", generateWebsite);

  document.getElementById("buildPrompt")
    ?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        generateWebsite();
      }
    });
});