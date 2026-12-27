// Shared admin helper: confirm an action, send it, then reload the page.
async function adminAction(url, method, message) {
  if (!confirm(message)) return;

  try {
    const response = await fetch(url, { method });
    if (response.ok) {
      location.reload();
      return;
    }

    const body = await response.json().catch(() => ({}));
    alert(`Error ${response.status}${body.error ? `: ${body.error}` : ""}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    alert(`Request failed: ${detail}`);
  }
}

globalThis.adminAction = adminAction;
