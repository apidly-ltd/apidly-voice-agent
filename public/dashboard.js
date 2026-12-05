// Polls /api/status and renders it. All text goes in through textContent (caller speech is untrusted).
const $ = (id) => document.getElementById(id);
const usd = (n) => `$${Number(n).toFixed(n < 1 ? 4 : 2)}`;
const KEY = "voice-agent-dashboard-token";

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

function fill(list, items, render, empty) {
  list.replaceChildren(...(items.length ? items.map(render) : [el("li", empty, "muted")]));
}

function bar(node, used, limit) {
  const pct = limit > 0 ? Math.min(100, (used / limit) * 100) : 100;
  node.style.width = `${pct}%`;
  node.className = pct >= 90 ? "hot" : pct >= 60 ? "warm" : "";
}

function render(s) {
  $("biz").textContent = s.business;
  document.title = `${s.business}: live calls and spend`;
  $("model").textContent = s.model;
  $("warm").textContent = s.modelWarm ? "worker ready" : "may need a cold start";
  $("warm").className = `pill ${s.modelWarm ? "ok" : ""}`;
  const b = s.budget;
  $("dayUsd").textContent = usd(b.today.usd);
  $("dayLimit").textContent = usd(b.today.limit);
  $("calls").textContent = b.today.calls;
  $("monthUsd").textContent = usd(b.month.usd);
  $("monthLimit").textContent = usd(b.month.limit);
  bar($("dayBar"), b.today.usd, b.today.limit);
  bar($("monthBar"), b.month.usd, b.month.limit);
  $("limits").textContent = `Per call: ${b.perCall.maxSeconds}s, ${b.perCall.maxModelTurns} model turns. Per caller: ${b.perCall.callerDailyCalls} calls a day.`;

  const live = b.active[0];
  $("active").textContent = live ? `Caller ${live.caller} · ${live.seconds}s · ${live.modelTurns} model turns · ${usd(live.usd)} so far` : "No call right now.";
  const t = s.transcripts[0];
  fill(
    $("transcript"),
    t ? t.lines.slice(-14) : [],
    (l) => {
      const li = el("li", undefined, l.who);
      li.append(el("b", l.who), el("span", ` ${l.text}`));
      return li;
    },
    "Transcripts of the last calls appear here (kept in memory only)."
  );
  fill($("bookings"), s.bookings, (bk) => el("li", `${bk.slot} · ${bk.service} · ${bk.name} · ${bk.confirmation}`), "None yet.");
  fill($("messages"), s.messages, (m) => el("li", `${m.at.slice(0, 16).replace("T", " ")} · ${m.name}: ${m.message}`), "None yet.");
  $("recent").replaceChildren(
    ...b.recent.map((c) => {
      const tr = document.createElement("tr");
      for (const v of [c.at.slice(0, 19).replace("T", " "), c.caller, `${c.seconds}s`, c.modelTurns, `${c.modelSeconds}s`, usd(c.usd), c.outcome]) tr.append(el("td", String(v)));
      return tr;
    })
  );
}

async function poll() {
  const token = sessionStorage.getItem(KEY) ?? "";
  try {
    const res = await fetch("/api/status", { headers: token ? { authorization: `Bearer ${token}` } : {}, cache: "no-store" });
    if (res.status === 401) {
      $("auth").hidden = false;
      return;
    }
    $("auth").hidden = true;
    render(await res.json());
  } catch {
    // server restarting; try again
  } finally {
    setTimeout(poll, 1500);
  }
}

$("auth").addEventListener("submit", (e) => {
  e.preventDefault();
  sessionStorage.setItem(KEY, $("token").value);
  $("token").value = "";
});
poll();
