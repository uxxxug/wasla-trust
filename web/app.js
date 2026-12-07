/**
 * صفحةُ Trust الدنيا (TR-4، مقياسُ القبولِ الثاني): كلُّ ما تفعلُه يمرُّ بواجهةِ HTTP نفسِها
 * التي يستهلكُها أيُّ عميل. لا قاعدةَ بياناتٍ هنا ولا منطقَ ثقةٍ: الصفحةُ تعرضُ ما يعودُ من
 * الخادمِ كما هو، ولا تحسبُ مستوًى ولا تُخفي حكماً بنفسِها.
 *
 * المصادقةُ في وضعِ التطويرِ رأسُ `x-identity-id` (S-1)؛ المعرّفُ يُحفَظُ في `localStorage`
 * لأنّ البيئةَ تطويريّةٌ محلّيّةٌ وحدَها.
 */

const state = { identity: localStorage.getItem("wasla.trust.identity") ?? "" };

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

function button(label, onClick, className) {
  const node = el("button", label, className);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

async function api(path, options = {}) {
  const headers = Object.assign({}, options.headers);
  if (state.identity) headers["x-identity-id"] = state.identity;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(path, Object.assign({}, options, { headers }));
  const isJson = (response.headers.get("content-type") ?? "").includes("application/json");
  const payload = isJson ? await response.json() : await response.text();
  if (!response.ok) {
    const reason = isJson && payload && payload.code ? payload.code : `HTTP ${response.status}`;
    throw new Error(reason);
  }
  return payload;
}

async function command(payload) {
  const result = await api("/v1/network/commands", { method: "POST", body: JSON.stringify(payload) });
  /**
   * البوّابةُ تُعيدُ `200 { found: false }` حين لا يرى السائلُ الهدف، وهذا تصميمٌ مقصودٌ
   * (لا يُكشَفُ وجودُ الآخرين بالفرقِ بينَ الردود). لكنّ الصفحةَ لا يجوزُ أن تُعلِنَ نجاحاً
   * لم يقع: نُحوِّلُ `found: false` إلى خطأٍ صريحٍ قبلَ التحديث.
   */
  if (result && typeof result === "object" && result.found === false) throw new Error("NOT_FOUND");
  await refresh();
  return result;
}

/**
 * رموزُ الأخطاءِ التي يعيدُها الخادمُ تُترجَمُ إلى جملةٍ عربيّةٍ واحدة؛ لا يُعرَضُ نصُّ الخطأِ
 * الخامُّ ولا اسمُ الاستثناءِ، لأنّهما يسرّبان تفاصيلَ داخليةً ولا يفهمُهما مستخدمٌ عاديٌّ.
 */
const ERROR_TEXT = {
  ACTOR_UNAVAILABLE: "صاحبُ الحسابِ غيرُ متاح.",
  ALREADY_INVITED: "دعوةٌ قائمةٌ لهذا الشخصِ في هذه الدائرة.",
  ALREADY_MEMBER: "هذا الشخصُ عضوٌ بالفعل.",
  BLOCKED: "العلاقةُ محظورةٌ فلا يجوزُ هذا الإجراء.",
  CIRCLE_LIMIT: "بلغتَ حدَّ الدوائر.",
  CIRCLE_NOT_FOUND: "الدائرةُ غيرُ موجودة.",
  DAILY_INVITE_LIMIT: "بلغتَ حدَّ الدعواتِ اليوم.",
  ENDORSEMENT_NOT_FOUND: "لا تزكيةَ بهذا الوصف.",
  INVALID: "المُدخَلُ غيرُ صالح.",
  MEMBER_LIMIT: "بلغتِ الدائرةُ حدَّ الأعضاء.",
  NETWORK_STORE_NOT_AVAILABLE: "المخزنُ غيرُ متاحٍ الآن؛ أعدِ المحاولةَ بعدَ قليل.",
  NOT_A_MEMBER: "لستَ عضواً في هذه الدائرة.",
  NOT_ELIGIBLE: "لا يجوزُ هذا الإجراءُ في هذه الحالة.",
  NOT_FOUND: "لا شيءَ بهذا الرمز.",
  SELF: "هذا رمزُك أنت.",
  UNAUTHENTICATED: "لا معرّفَ صالحاً: كلُّ نداءٍ سيعودُ 401.",
  WASLA_QR_UNAVAILABLE: "رمزُ QR غيرُ مُهيَّأٍ على الخادمِ؛ البطاقةُ تعملُ والرمزُ معطَّل.",
};

function fail(error) {
  const message =
    error && typeof error.message === "string" && error.message.length > 0 ? error.message : "";
  if (message === "" || error.name === "TypeError") {
    log("تعذّرَ الاتّصالُ بالخادم؛ تحقّقْ من الشبكةِ ومن عملِ الخدمة.", true);
    return;
  }
  log(ERROR_TEXT[message] ?? `تعذّرَ إتمامُ العملية (رمزُ الخطأ: ${message}).`, true);
}

function setIdentity(value) {
  state.identity = value.trim();
  if (state.identity) localStorage.setItem("wasla.trust.identity", state.identity);
  else localStorage.removeItem("wasla.trust.identity");
  $("identity").value = state.identity;
  $("identity-state").textContent = state.identity
    ? `تعملُ الآن بمعرّف ${state.identity}`
    : "لا معرّفَ بعد: كلُّ نداءٍ سيعودُ 401.";
}

/* ---------- بطاقتي ---------- */

async function renderMyCard() {
  const box = $("my-card");
  box.replaceChildren();
  if (!state.identity) {
    box.append(el("p", "لم تُعرَضْ بعد.", "empty"));
    return;
  }
  const card = await api("/v1/me/card");
  box.append(el("p", card.wasla_code, "code"));
  box.append(el("p", `${card.display_name} — التوثيق: ${card.identity.verified ? "موثَّق" : "غير موثَّق"}`, "hint"));
  if (card.qr) {
    const blob = await fetch("/v1/me/card/qr.svg", { headers: { "x-identity-id": state.identity } });
    if (blob.ok) {
      const image = el("img", null, "qr");
      image.alt = "رمز QR لبطاقتي";
      image.src = URL.createObjectURL(await blob.blob());
      box.append(image);
    }
    box.append(el("p", `إصدار الرمز: ${card.qr.version} — أيُّ رمزٍ من إصدارٍ سابقٍ لا يُقرأ.`, "hint"));
  } else {
    box.append(el("p", "لا سرَّ توقيعٍ مُهيَّأً: الرمزُ معطَّلٌ والبطاقةُ تعمل.", "hint"));
  }
}

/* ---------- من هذا؟ ---------- */

function relationshipLabel(level) {
  return (
    {
      NONE: "لا علاقة",
      SAVED: "محفوظ",
      RESTRICTED: "مقيَّد",
      CIRCLE_MEMBER: "عضو دائرة",
      ACTIVE_ENGAGEMENT: "تعامل نشط",
      VERIFIED_COUNTERPART: "طرف موثَّق",
      BLOCKED: "محظور",
    }[level] ?? level
  );
}

const RELATIONSHIP_DONE = {
  saved: "حُفِظتِ العلاقة.",
  restricted: "قُيِّدتِ العلاقة؛ لا تزكيةَ بعدَها.",
  blocked: "حُظِر الشخص، وانتُزِعت عضويّتُه من الدوائرِ المشتركةِ وسُحِبت التزكياتُ بينكما.",
  none: "مُحِيَتِ العلاقة.",
};

function renderPerson(card) {
  const box = $("lookup-result");
  box.replaceChildren();
  if (!card.found) {
    box.append(el("p", "لا بطاقةَ لهذا الرمز.", "empty"));
    return;
  }
  if (card.self) {
    box.append(el("p", "هذا رمزُك أنت.", "empty"));
    return;
  }
  box.append(el("p", card.wasla_code, "code"));
  box.append(el("p", `${card.first_name ?? "بلا اسم"} — ${relationshipLabel(card.relationship.level)}`, "hint"));
  if (card.trust === null) {
    box.append(el("p", "لا طبقاتِ ثقةٍ معروضةٍ لمن حظرك.", "empty"));
    return;
  }
  box.append(
    el("p", `توثيق الهويّة من Core: ${card.trust.identity.verified ? "موثَّق" : "غير موثَّق"}`, "hint"),
  );
  const endorsement = card.trust.endorsement;
  box.append(el("p", `زكّاه من دوائره: ${endorsement.endorsed_by_circle_members.length}`, "hint"));
  if (endorsement.endorsed_by_circle_members.length > 0) {
    box.append(el("p", "التزكيةُ رأيٌ شخصيٌّ من المزكّي في من يعرفُه، وليست توثيقاً من وصلة ولا ضماناً ولا تقييماً لأيِّ خدمة.", "disclaimer"));
  }
  const actions = el("div", null, "actions");
  for (const [label, relationshipState, className] of [
    ["احفظ", "saved", "secondary"],
    ["قيّد", "restricted", "secondary"],
    ["احظر", "blocked", "danger"],
    ["امحُ العلاقة", "none", "secondary"],
  ]) {
    actions.append(
      button(label, async () => {
        try {
          await command({ command: "relationship.set", wasla_code: card.wasla_code, state: relationshipState });
          log(RELATIONSHIP_DONE[relationshipState] ?? "تمّ التغيير.");
        } catch (error) {
          fail(error);
        }
      }, className),
    );
  }
  if (card.relationship.can_endorse) {
    actions.append(
      button("زكّه", async () => {
        try {
          await command({ command: "endorsement.give", wasla_code: card.wasla_code });
          log("أُعطيتِ التزكية؛ لا تظهرُ حتّى يوافقَ صاحبُها.");
        } catch (error) {
          fail(error);
        }
      }, "secondary"),
    );
  }
  box.append(actions);
}

/* ---------- النظرتِي ---------- */

function renderInvites(overview) {
  const box = $("invites");
  box.replaceChildren();
  if (overview.incoming_invites.length === 0) box.append(el("p", "لا دعواتٍ واردة.", "empty"));
  for (const invite of overview.incoming_invites) {
    const row = el("div", null, "row");
    row.append(el("p", `${invite.inviter_first_name} يدعوك إلى «${invite.circle_name}»`, ""));
    if (invite.note) row.append(el("p", invite.note, "hint"));
    const actions = el("div", null, "actions");
    for (const action of ["accept", "decline"]) {
      actions.append(
        button(action === "accept" ? "اقبل" : "ارفض", async () => {
          try {
            await command({ command: "circle.respond", circle_id: invite.circle_id, action });
            log(action === "accept" ? "قُبِلتِ الدعوة." : "رُفِضتِ الدعوة.");
          } catch (error) {
            fail(error);
          }
        }, action === "accept" ? "" : "secondary"),
      );
    }
    row.append(actions);
    box.append(row);
  }
}

function renderCircle(circle, mine) {
  const row = el("div", null, "row");
  row.append(el("p", `${circle.name} — ${circle.active_members ?? circle.members_count ?? circle.members?.length ?? 0} عضو`, ""));
  row.append(el("p", `المعرّف: ${circle.id}`, "hint"));
  const actions = el("div", null, "actions");
  actions.append(
    button(mine ? "احذف الدائرة" : "غادر", async () => {
      try {
        await command({ command: mine ? "circle.delete" : "circle.leave", circle_id: circle.id });
        log(mine ? "حُذِفتِ الدائرة." : "غادرتَ الدائرة.");
      } catch (error) {
        fail(error);
      }
    }, "danger"),
  );
  row.append(actions);

  const inviteId = `invite-${circle.id}`;
  const inviteLabel = el("label", "ادعُ إلى هذه الدائرة — رمزُ وصلـة", "hint");
  inviteLabel.htmlFor = inviteId;
  const inviteCode = el("input", null, "");
  inviteCode.id = inviteId;
  inviteCode.autocomplete = "off";
  inviteCode.spellcheck = false;
  inviteCode.placeholder = "WSL-XXXX-XXXX-1";
  const inviteNote = el("input", null, "");
  inviteNote.autocomplete = "off";
  inviteNote.maxLength = 120;
  inviteNote.placeholder = "ملاحظة (اختياري)";
  inviteNote.setAttribute("aria-label", "ملاحظة الدعوة (اختياري)");
  const inviteForm = el("form", null, "inline-form");
  inviteForm.append(
    inviteLabel,
    inviteCode,
    inviteNote,
    button("أرسِل الدعوة", async (event) => {
      if (event && typeof event.preventDefault === "function") event.preventDefault();
      const code = inviteCode.value.trim();
      if (!code) {
        log("اكتبْ رمزَ وصلـةٍ قبلَ الإرسال.", true);
        inviteCode.focus();
        return;
      }
      try {
        await command({ command: "circle.invite", circle_id: circle.id, wasla_code: code, note: inviteNote.value });
        log("أُرسِلتِ الدعوة.");
      } catch (error) {
        fail(error);
      }
    }, "secondary"),
  );
  inviteForm.addEventListener("submit", (event) => event.preventDefault());
  row.append(inviteForm);
  return row;
}

function renderCircles(overview) {
  const box = $("circles");
  box.replaceChildren();
  for (const circle of overview.circles) box.append(renderCircle(circle, circle.owner === true || circle.is_owner === true));
  if (overview.circles.length === 0) box.append(el("p", "لا دوائرَ بعد.", "empty"));
}

function renderEndorsements(overview) {
  const box = $("endorsements");
  box.replaceChildren();
  for (const received of overview.endorsements_received) {
    const row = el("div", null, "row");
    row.append(el("p", `زكّاك ${received.first_name} (${received.wasla_code})`));
    row.append(el("p", received.displayed ? "معروضةٌ بموافقتك." : "مخفيّةٌ حتّى توافق.", "hint"));
    const actions = el("div", null, "actions");
    actions.append(
      button(received.displayed ? "أخفِها" : "اعرضها", async () => {
        try {
          await command({
            command: received.displayed ? "endorsement.hide" : "endorsement.display",
            wasla_code: received.wasla_code,
          });
          log(received.displayed ? "أُخفيتِ التزكية." : "عُرضتِ التزكية.");
        } catch (error) {
          fail(error);
        }
      }, "secondary"),
    );
    row.append(actions);
    box.append(row);
  }
  for (const given of overview.endorsements_given) {
    const row = el("div", null, "row");
    row.append(el("p", `زكّيتَ ${given.first_name} (${given.wasla_code})`));
    row.append(
      button("اسحب", async () => {
        try {
          await command({ command: "endorsement.revoke", wasla_code: given.wasla_code });
          log("سُحِبتِ التزكية.");
        } catch (error) {
          fail(error);
        }
      }, "danger"),
    );
    box.append(row);
  }
  if (overview.endorsements_received.length + overview.endorsements_given.length === 0) {
    box.append(el("p", "لا تزكيات.", "empty"));
  }
}

/**
 * حالةُ التحميل: الشاشةُ تُعلِمُ أنّ الطلبَ جارٍ بدلَ أن تبدوَ فارغةً أو جامدةً.
 * تُطفَأُ في `finally` كي لا تبقى «جارٍ…» على الشاشةِ إن فشلَ الطلب.
 */
async function refresh() {
  if (!state.identity) return;
  const busy = $("busy");
  if (busy) busy.textContent = "جارٍ التحديث…";
  try {
    await renderMyCard();
    const overview = await api("/v1/network/overview");
    renderInvites(overview);
    renderCircles(overview);
    renderEndorsements(overview);
    const stale = $("log")?.querySelector("[data-retry]");
    if (stale) stale.remove();
  } catch (error) {
    // رسالةٌ عربيّةٌ واحدةٌ بلا رمزٍ خامّ، وبجانبها إعادةُ محاولةٍ ظاهرةٌ لا إعادةُ تحميلٍ يدويّة.
    log("تعذّرَ تحديثُ الصفحةِ. تحقّقْ من الاتصال ثمّ أعِدِ المحاولة.", true);
    const retry = $("log");
    if (retry && !retry.querySelector("[data-retry]")) {
      const again = button("أعِدِ المحاولة", () => void refresh(), "secondary");
      again.dataset.retry = "1";
      retry.append(" ", again);
    }
  } finally {
    if (busy) busy.textContent = "";
  }
}

/* ---------- الأحداث ---------- */

$("identity-form").addEventListener("submit", (event) => {
  event.preventDefault();
  setIdentity($("identity").value);
  void refresh();
});

$("enroll-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = $("enroll-name").value.trim();
  if (!name) {
    log("اكتبْ اسماً معروضاً قبلَ التسجيل.", true);
    $("enroll-name").focus();
    return;
  }
  try {
    const enrolled = await api("/v1/dev/enrollments", {
      method: "POST",
      body: JSON.stringify({ display_name: name }),
    });
    setIdentity(enrolled.identity_id);
    $("enroll-name").value = "";
    log(`سُجِّلتَ: ${enrolled.wasla_code}`);
    await refresh();
  } catch (error) {
    fail(error);
  }
});

$("lookup-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const value = $("lookup").value.trim();
  if (!value) return;
  const body = value.split(".").length === 4 ? { qr_token: value } : { wasla_code: value };
  try {
    renderPerson(await api("/v1/network/people", { method: "POST", body: JSON.stringify(body) }));
  } catch (error) {
    fail(error);
  }
});

$("circle-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = $("circle-name").value.trim();
  if (!name) return;
  try {
    await command({ command: "circle.create", name });
    $("circle-name").value = "";
    log("أُنشِئتِ الدائرة.");
  } catch (error) {
    fail(error);
  }
});

$("rotate").addEventListener("click", async () => {
  try {
    await command({ command: "card.rotate_qr" });
    log("دُوِّر الرمز؛ كلُّ رمزٍ سابقٍ صارَ لا يُقرأ.");
  } catch (error) {
    fail(error);
  }
});

setIdentity(state.identity);
void refresh();
