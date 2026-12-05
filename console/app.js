const grid = document.getElementById("channel-grid");
const statusEl = document.getElementById("status");

const storageKey = "blud.apiKey";

function token() {
  return localStorage.getItem(storageKey) ?? "";
}

function setStatus(text, tone) {
  statusEl.textContent = text;
  if (tone) statusEl.dataset.tone = tone;
  else statusEl.removeAttribute("data-tone");
}

function authPrompt() {
  if (document.querySelector(".auth")) return;
  const form = document.createElement("form");
  form.className = "auth";
  form.innerHTML =
    '<input type="password" placeholder="API key" aria-label="API key" />' +
    '<button type="submit">Connect</button>';
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const input = form.querySelector("input");
    localStorage.setItem(storageKey, input.value.trim());
    form.remove();
    setStatus("Connecting…");
    load();
  });
  statusEl.after(form);
}

async function api(path, options) {
  const headers = { ...(options && options.headers ? options.headers : {}) };
  if (token()) headers["x-blud-key"] = token();
  const response = await fetch(path, { ...options, headers });
  if (response.status === 401) {
    authPrompt();
    throw new Error("unauthorized");
  }
  if (!response.ok) throw new Error("request failed: " + response.status);
  return response.json();
}

function render(channels) {
  grid.replaceChildren();
  for (const channel of channels) {
    const item = document.createElement("li");
    item.textContent = channel.label;
    item.dataset.channel = channel.id;
    item.dataset.enabled = String(channel.enabled);
    if (channel.setupRequired) item.dataset.setup = "true";
    item.tabIndex = 0;
    item.setAttribute("role", "button");
    item.setAttribute("aria-pressed", String(channel.enabled));
    item.title = channel.capabilities.join(", ");

    const toggle = async () => {
      const next = item.dataset.enabled !== "true";
      item.dataset.enabled = String(next);
      item.setAttribute("aria-pressed", String(next));
      try {
        await api("/v1/channels/" + channel.id, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: next })
        });
        setStatus(channel.label + (next ? " enabled" : " disabled"));
      } catch (error) {
        item.dataset.enabled = String(!next);
        setStatus("Could not update " + channel.label, "error");
      }
    };

    item.addEventListener("click", toggle);
    item.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        void toggle();
      }
    });
    grid.append(item);
  }
}

async function load() {
  try {
    const payload = await api("/v1/channels");
    render(payload.channels);
    const enabled = payload.channels.filter((channel) => channel.enabled).length;
    setStatus(enabled + " of " + payload.channels.length + " channels enabled");
  } catch (error) {
    if (error.message !== "unauthorized") setStatus("Runtime unreachable: " + error.message, "error");
  }
}

load();
