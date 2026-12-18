/**
 * صفحةُ حسابِ Trust الأصيل (TR-8 + TR-4، `TRUST_AUTH_MODE=native`): الدخولُ والتسجيلُ والاستعادة،
 * ثمّ البطاقةُ ورمزُ QR والجلسات. كلُّ ما تفعلُه يمرُّ بواجهةِ HTTP نفسِها (`/v1/auth/*` و`/v1/me/card`).
 *
 * الرمزُ (Bearer) يبقى في ذاكرةِ الصفحةِ وحدَها: لا `localStorage` ولا `sessionStorage` ولا كعكة، فنصٌّ
 * محقونٌ لا يجدُ رمزاً مخزَّناً، وإعادةُ التحميلِ تُخرِجُ المستخدم. لا `innerHTML`: كلُّ نصٍّ يُكتَبُ بـ`textContent`.
 */

const state = { token: null, sessionId: null };

const $ = (id) => document.getElementById(id);

function log(message, isError = false) {
  const element = $("log");
  element.textContent = message;
  element.classList.toggle("error", isError);
}

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}

class ApiError extends Error {
  constructor(code, status) {
    super(code);
    this.status = status;
  }
}

async function api(path, options = {}) {
  const headers = Object.assign({}, options.headers);
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(path, Object.assign({}, options, { headers, credentials: "omit" }));
  if (response.status === 204) return null;
  const isJson = (response.headers.get("content-type") ?? "").includes("application/json");
  const payload = isJson ? await response.json() : await response.text();
  if (!response.ok) {
    const code = isJson && payload && typeof payload.code === "string" ? payload.code : `HTTP_${response.status}`;
    throw new ApiError(code, response.status);
  }
  return payload;
}

const ERROR_TEXT = {
  INVALID_REQUEST: "المُدخَلُ غيرُ صالح.",
  INVALID_EMAIL: "البريدُ الإلكترونيُّ غيرُ صالح.",
  WEAK_PASSWORD: "كلمةُ المرورِ بين 12 و200 حرف.",
  EMAIL_TAKEN: "لهذا البريدِ حسابٌ قائم؛ ادخلْ أو استعِدْ كلمةَ المرور.",
  INVALID_CREDENTIALS: "البريدُ أو كلمةُ المرورِ غيرُ صحيحة.",
  ACCOUNT_SUSPENDED: "هذا الحسابُ موقوف.",
  RATE_LIMITED: "محاولاتٌ كثيرة؛ انتظرْ قليلاً ثمّ أعِدِ المحاولة.",
  UNAUTHENTICATED: "انتهت الجلسة؛ ادخلْ من جديد.",
  ACCOUNT_STORE_UNAVAILABLE: "الخدمةُ غيرُ متاحةٍ الآن؛ أعِدِ المحاولةَ بعدَ قليل.",
  NETWORK_STORE_NOT_AVAILABLE: "المخزنُ غيرُ متاحٍ الآن؛ أعِدِ المحاولةَ بعدَ قليل.",
  WASLA_QR_UNAVAILABLE: "رمزُ QR غيرُ مُهيَّأٍ على الخادم؛ البطاقةُ تعملُ والرمزُ معطَّل.",
  NOT_FOUND: "غيرُ موجود.",
  FORBIDDEN: "لا تملكُ صلاحيةَ هذه العملية.",
  RECOVERY_TOKEN_INVALID: "رابطُ الاستعادةِ غيرُ صالحٍ أو انتهى.",
  CURRENT_PASSWORD_INVALID: "كلمةُ المرورِ الحاليةُ غيرُ صحيحة.",
};

function fail(error) {
  if (!(error instanceof ApiError)) {
    log("تعذّرَ الاتّصالُ بالخادم؛ تحقّقْ من الشبكةِ ثمّ أعِدِ المحاولة.", true);
    return;
  }
  if (error.status === 401 && state.token) {
    signOutLocally();
    log(ERROR_TEXT.UNAUTHENTICATED, true);
    return;
  }
  log(ERROR_TEXT[error.message] ?? `تعذّرَ إتمامُ العملية (رمزُ الخطأ: ${error.message}).`, true);
}

function show(signedIn) {
  $("signed-in").hidden = !signedIn;
  $("signed-out").hidden = signedIn;
}

function clearSecrets() {
  for (const id of ["login-password", "register-password"]) $(id).value = "";
}

function signOutLocally() {
  state.token = null;
  state.sessionId = null;
  for (const id of ["me", "my-card", "sessions"]) $(id).replaceChildren();
  show(false);
}

/* ---------- الحساب ---------- */

async function start(grant, message) {
  state.token = grant.token;
  clearSecrets();
  show(true);
  log(message);
  await refresh();
}

async function refresh() {
  try {
    const session = await api("/v1/auth/session");
    state.sessionId = session.session_id;
    const email = el("bdi", session.account.email);
    email.dir = "ltr";
    $("me").replaceChildren(email, el("span", ` — الدور: ${session.account.role}`));
    await Promise.all([renderCard(), renderSessions()]);
  } catch (error) {
    fail(error);
  }
}

/* ---------- بطاقتي ---------- */

async function renderCard() {
  const box = $("my-card");
  box.replaceChildren();
  const card = await api("/v1/me/card");
  box.append(el("p", card.wasla_code, "code"));
  const name = card.display_name ?? "بلا اسمٍ معروض";
  box.append(el("p", `${name} — التوثيق: ${card.identity.verified ? "موثَّق" : "غير موثَّق"}`, "hint"));
  if (!card.qr) {
    box.append(el("p", "لا سرَّ توقيعٍ مُهيَّأً: الرمزُ معطَّلٌ والبطاقةُ تعمل.", "hint"));
    return;
  }
  const response = await fetch("/v1/me/card/qr.svg", {
    headers: { authorization: `Bearer ${state.token}` },
    credentials: "omit",
  });
  if (response.ok) {
    const image = el("img", null, "qr");
    image.alt = `رمز QR لبطاقتي ${card.wasla_code}`;
    image.src = URL.createObjectURL(await response.blob());
    box.append(image);
  }
  box.append(el("p", `إصدار الرمز: ${card.qr.version} — أيُّ رمزٍ من إصدارٍ سابقٍ لا يُقرأ.`, "hint"));
}

/* ---------- جلساتي ---------- */

const dateText = (iso) => new Date(iso).toLocaleString("ar", { dateStyle: "medium", timeStyle: "short" });

async function renderSessions() {
  const box = $("sessions");
  box.replaceChildren();
  const { sessions } = await api("/v1/auth/sessions");
  const list = el("ul", null, "sessions");
  for (const s of sessions) {
    const item = el("li", null, "row");
    item.append(el("span", `${s.current ? "هذه الجلسة" : "جلسةٌ أخرى"} — منذ ${dateText(s.created_at)}، تنتهي ${dateText(s.expires_at)}`));
    if (!s.current) {
      const end = el("button", "أنهِها", "secondary");
      end.type = "button";
      end.setAttribute("aria-label", `أنهِ الجلسةَ التي بدأت ${dateText(s.created_at)}`);
      end.addEventListener("click", async () => {
        try {
          await api(`/v1/auth/sessions/${encodeURIComponent(s.session_id)}/revoke`, { method: "POST" });
          log("أُنهيَت الجلسة.");
          await renderSessions();
        } catch (error) {
          fail(error);
        }
      });
      item.append(end);
    }
    list.append(item);
  }
  box.append(list);
}

/* ---------- الأحداث ---------- */

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const grant = await api("/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: $("login-email").value.trim(), password: $("login-password").value }),
    });
    await start(grant, "دخلت.");
  } catch (error) {
    fail(error);
  }
});

$("register-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const body = { email: $("register-email").value.trim(), password: $("register-password").value };
  const name = $("register-name").value.trim();
  if (name) body.display_name = name;
  try {
    const grant = await api("/v1/auth/register", { method: "POST", body: JSON.stringify(body) });
    await start(grant, "أُنشئَ حسابُك ودخلت.");
  } catch (error) {
    fail(error);
  }
});

$("recover-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await api("/v1/auth/recover/request", { method: "POST", body: JSON.stringify({ email: $("recover-email").value.trim() }) });
    // الجوابُ نفسُه لكلِّ بريد: لا تكشفُ الصفحةُ وجودَ الحساب.
    log("إن كانَ لهذا البريدِ حساب، فسيصلُه رابطُ الاستعادة.");
  } catch (error) {
    fail(error);
  }
});

$("logout").addEventListener("click", async () => {
  try {
    await api("/v1/auth/logout", { method: "POST" });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) {
      fail(error);
      return;
    }
  }
  signOutLocally();
  log("خرجت.");
});

$("revoke-others").addEventListener("click", async () => {
  try {
    const result = await api("/v1/auth/sessions/revoke-others", { method: "POST" });
    log(`أُنهيَت ${result.revoked} جلسة/جلسات أخرى.`);
    await renderSessions();
  } catch (error) {
    fail(error);
  }
});

$("rotate").addEventListener("click", async () => {
  try {
    await api("/v1/network/commands", { method: "POST", body: JSON.stringify({ command: "card.rotate_qr" }) });
    log("دُوِّر الرمز؛ كلُّ رمزٍ سابقٍ صارَ لا يُقرأ.");
    await renderCard();
  } catch (error) {
    fail(error);
  }
});

show(false);
