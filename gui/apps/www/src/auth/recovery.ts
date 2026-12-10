export type RecoveryPage = "forgot-password" | "forgot-username";

export function recoveryContent(route: RecoveryPage) {
  const password = route === "forgot-password";
  return `
    <p id="recovery-availability" role="status">Checking email recovery availability…</p>
    <form id="recovery-request" class="account-form" method="post" action="/api/auth/recovery/${password ? "password" : "username"}/request" hidden>
      <p>Enter the verified email address for your bapX account.</p>
      <label for="recovery-email">Email address</label>
      <input id="recovery-email" name="email" type="email" autocomplete="email" autocapitalize="none" spellcheck="false" maxlength="254" required>
      <button class="button button-primary" type="submit">${password ? "Request a reset code" : "Request my sign-in identifier"}</button>
    </form>${password ? `
    <form id="recovery-finish" class="account-form" method="post" action="/api/auth/recovery/password/finish" hidden>
      <label for="recovery-code">Reset code</label>
      <input id="recovery-code" name="code" autocomplete="one-time-code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required>
      <label for="recovery-password">New password</label>
      <input id="recovery-password" name="password" type="password" autocomplete="new-password" aria-describedby="recovery-password-help" required maxlength="256">
      <p id="recovery-password-help">Use 15 to 128 characters.</p>
      <label for="recovery-confirm">Confirm new password</label>
      <input id="recovery-confirm" type="password" autocomplete="new-password" required maxlength="256">
      <button class="button button-primary" type="submit">Reset password</button>
    </form>` : ""}
    <p class="account-help"><a href="/sign-in/">Back to sign in</a></p>`;
}
