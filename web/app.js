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
  await refresh();
  return result;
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
          log(`تمّ: ${label}`);
        } catch (error) {
          log(`فشل: ${error.message}`, true);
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
          log(`فشل: ${error.message}`, true);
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
            log(`فشل: ${error.message}`, true);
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
  row.append(el("p", `${circle.name} — ${circle.members_count ?? circle.members?.length ?? 0} عضو`, ""));
  row.append(el("p", `المعرّف: ${circle.id}`, "hint"));
  const actions = el("div", null, "actions");
  actions.append(
    button("ادعُ برمز", async () => {
      const code = window.prompt("رمز وصلـة للشخص المدعوّ:");
      if (!code) return;
      const note = window.prompt("ملاحظة (اختياري):") ?? "";
      try {
        await command({ command: "circle.invite", circle_id: circle.id, wasla_code: code.trim(), note });
        log("أُرسِلتِ الدعوة.");
      } catch (error) {
        log(`فشل: ${error.message}`, true);
      }
    }, "secondary"),
  );
  actions.append(
    button(mine ? "احذف الدائرة" : "غادر", async () => {
      try {
        await command({ command: mine ? "circle.delete" : "circle.leave", circle_id: circle.id });
        log(mine ? "حُذِفتِ الدائرة." : "غادرتَ الدائرة.");
      } catch (error) {
        log(`فشل: ${error.message}`, true);
      }
    }, "danger"),
  );
  row.append(actions);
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
          log(`فشل: ${error.message}`, true);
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
          log(`فشل: ${error.message}`, true);
        }
      }, "danger"),
    );
    box.append(row);
  }
  if (overview.endorsements_received.length + overview.endorsements_given.length === 0) {
    box.append(el("p", "لا تزكيات.", "empty"));
  }
}

async function refresh() {
  if (!state.identity) return;
  try {
    await renderMyCard();
    renderInvites(await api("/v1/network/overview"));
    renderCircles(await api("/v1/network/overview"));
    renderEndorsements(await api("/v1/network/overview"));
  } catch (error) {
    log(`تعذّر التحديث: ${error.message}`, true);
  }
}

/* ---------- الأحداث ---------- */

$("identity-form").addEventListener("submit", (event) => {
  event.preventDefault();
  setIdentity($("identity").value);
  void refresh();
});

$("enroll").addEventListener("click", async () => {
  const name = window.prompt("الاسم المعروض:");
  if (!name) return;
  try {
    const enrolled = await api("/v1/dev/enrollments", {
      method: "POST",
      body: JSON.stringify({ display_name: name }),
    });
    setIdentity(enrolled.identity_id);
    log(`سُجِّلتَ: ${enrolled.wasla_code}`);
    await refresh();
  } catch (error) {
    log(`فشل التسجيل: ${error.message}`, true);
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
    log(`فشل العرض: ${error.message}`, true);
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
    log(`فشل الإنشاء: ${error.message}`, true);
  }
});

$("rotate").addEventListener("click", async () => {
  try {
    await command({ command: "card.rotate_qr" });
    log("دُوِّر الرمز؛ كلُّ رمزٍ سابقٍ صارَ لا يُقرأ.");
  } catch (error) {
    log(`فشل التدوير: ${error.message}`, true);
  }
});

setIdentity(state.identity);
void refresh();
