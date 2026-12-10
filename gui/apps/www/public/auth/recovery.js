const byId = (id) => document.getElementById(id);
const passwordRecovery = document.body.dataset.accountPage === "forgot-password";
const requestForm = byId("recovery-request");
const finishForm = byId("recovery-finish");
const status = byId("account-status");
let pending;

async function post(form, data) {
  const response = await fetch(form.action, {
    method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  const result = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.message || "Account recovery is unavailable. Try again later.");
  return result;
}

requestForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = requestForm.querySelector("button");
  if (button.disabled) return;
  button.disabled = true;
  status.textContent = "";
  const email = byId("recovery-email").value.trim();
  try {
    const result = await post(requestForm, { email });
    pending = { email, flow: result.flow };
    requestForm.hidden = true;
    if (passwordRecovery) {
      status.textContent = "Request accepted. If the address belongs to a verified account, check your email for a reset code. Enter it here within 10 minutes.";
      finishForm.hidden = false;
      byId("recovery-code").focus();
    } else {
      status.textContent = "Request accepted. If the address belongs to a verified account, check your email for your sign-in identifier.";
    }
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

finishForm?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = finishForm.querySelector("button");
  if (!pending || button.disabled) return;
  const code = byId("recovery-code").value.trim();
  const password = byId("recovery-password").value;
  const length = Array.from(password).length;
  if (length < 15 || length > 128) {
    status.textContent = "Use a password with 15 to 128 characters.";
    byId("recovery-password").focus();
    return;
  }
  if (password !== byId("recovery-confirm").value) {
    status.textContent = "Your passwords do not match.";
    byId("recovery-confirm").focus();
    return;
  }
  button.disabled = true;
  try {
    await post(finishForm, { ...pending, code, password });
    pending = undefined;
    finishForm.reset();
    finishForm.hidden = true;
    status.textContent = "Your password has been reset. Sign in with the new password.";
    document.querySelector('a[href="/sign-in/"]').focus();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

async function checkAvailability() {
  const notice = byId("recovery-availability");
  try {
    const response = await fetch("/api/auth/recovery/availability", { cache: "no-store", credentials: "same-origin", redirect: "error" });
    if (response.ok && (await response.json()).emailRecovery === true) {
      notice.hidden = true;
      requestForm.hidden = false;
      return;
    }
  } catch {
    // Keep the form closed unless the account service confirms availability.
  }
  notice.textContent = "Email account recovery is currently unavailable.";
}
void checkAvailability();
