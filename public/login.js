const form = document.getElementById("loginForm");
const errorBox = document.getElementById("loginError");
const button = document.getElementById("loginBtn");

// already signed in? go straight to the manager
fetch("/api/me").then((res) => {
  if (res.ok) location.replace("/");
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  errorBox.textContent = "";
  button.disabled = true;
  try {
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "mc-manager" },
      body: JSON.stringify({
        username: document.getElementById("username").value,
        password: document.getElementById("password").value,
      }),
    });
    if (res.ok) {
      location.replace("/");
      return;
    }
    const data = await res.json().catch(() => ({}));
    errorBox.textContent = data.error || "Sign in failed.";
    document.getElementById("password").value = "";
    document.getElementById("password").focus();
  } catch {
    errorBox.textContent = "Could not reach the server.";
  } finally {
    button.disabled = false;
  }
});
