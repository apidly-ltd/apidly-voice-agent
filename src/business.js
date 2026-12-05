// The agent's tools for one small business: opening hours, free slots, bookings and messages.
// Everything a booking needs lives in business.json, so another business only edits that file.

import { randomInt } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function loadBusiness(file) {
  const b = JSON.parse(readFileSync(file, "utf8"));
  for (const k of ["name", "greeting", "hours", "services", "slotMinutes"]) {
    if (!b[k]) throw new Error(`${file}: "${k}" is required`);
  }
  return b;
}

const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const fromMin = (n) => `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;

/** Local date and time of `t` in the business's time zone. */
export function localParts(t, timeZone) {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: timeZone || undefined,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), minutes: Number(p.hour) * 60 + Number(p.minute) };
}

function dateAt(y, m, d, offset) {
  const dt = new Date(Date.UTC(y, m - 1, d + offset));
  return {
    iso: dt.toISOString().slice(0, 10),
    weekday: dt.getUTCDay(),
    day: dt.getUTCDate(),
    month: dt.getUTCMonth(),
  };
}

export function spokenSlot(slot) {
  const [date, time] = slot.split(" ");
  const dt = new Date(`${date}T00:00:00Z`);
  const [h, m] = time.split(":").map(Number);
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  const t = m === 0 ? `${hour12} ${h < 12 ? "AM" : "PM"}` : `${hour12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  return `${DAY_NAMES[dt.getUTCDay()]} ${dt.getUTCDate()} ${MONTHS[dt.getUTCMonth()]} at ${t}`;
}

export class BookingStore {
  constructor(file) {
    this.file = file;
    this.data = { bookings: [], messages: [] };
    if (file) {
      try {
        this.data = { ...this.data, ...JSON.parse(readFileSync(file, "utf8")) };
      } catch {
        // first run
      }
    }
  }

  save() {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 2));
    renameSync(`${this.file}.tmp`, this.file);
  }
}

export class BusinessTools {
  constructor(business, store, { now = Date.now, sms = async () => false } = {}) {
    this.b = business;
    this.store = store;
    this.now = now;
    this.sms = sms;
  }

  service(idOrName) {
    const q = String(idOrName ?? "").toLowerCase().trim();
    if (!q) return null;
    return (
      this.b.services.find((s) => s.id === q) ??
      this.b.services.find((s) => s.name.toLowerCase() === q) ??
      this.b.services.find((s) => s.name.toLowerCase().includes(q) || q.includes(s.id)) ??
      null
    );
  }

  /** Resolves "today", "tomorrow", a weekday name or YYYY-MM-DD to a day offset within the booking window. */
  #dayOffsets(day) {
    const ahead = this.b.bookingDaysAhead ?? 7;
    const all = Array.from({ length: ahead + 1 }, (_, i) => i);
    if (!day) return all;
    const q = String(day).toLowerCase().trim();
    const { y, m, d } = localParts(this.now(), this.b.timezone);
    if (q === "today") return [0];
    if (q === "tomorrow") return [1];
    if (/^\d{4}-\d{2}-\d{2}$/.test(q)) return all.filter((o) => dateAt(y, m, d, o).iso === q);
    const wd = DAY_NAMES.findIndex((n) => n.toLowerCase().startsWith(q.slice(0, 3)));
    if (wd !== -1) return all.filter((o) => dateAt(y, m, d, o).weekday === wd).slice(0, 1);
    return all;
  }

  #busy(date) {
    return this.store.data.bookings
      .filter((bk) => bk.slot.startsWith(date))
      .map((bk) => {
        const start = toMin(bk.slot.split(" ")[1]);
        return [start, start + bk.minutes];
      });
  }

  freeSlots({ service, day, limit = 6 } = {}) {
    const svc = this.service(service) ?? this.b.services[0];
    const { y, m, d, minutes: nowMin } = localParts(this.now(), this.b.timezone);
    const out = [];
    for (const o of this.#dayOffsets(day)) {
      const date = dateAt(y, m, d, o);
      const hours = this.b.hours[WEEKDAYS[date.weekday]];
      if (!hours) continue;
      const open = toMin(hours[0]);
      const close = toMin(hours[1]);
      const busy = this.#busy(date.iso);
      for (let t = open; t + svc.minutes <= close; t += this.b.slotMinutes) {
        if (o === 0 && t < nowMin + 30) continue;
        if (busy.some(([s, e]) => t < e && t + svc.minutes > s)) continue;
        const slot = `${date.iso} ${fromMin(t)}`;
        out.push({ slot, spoken: spokenSlot(slot) });
        if (out.length >= limit) return { service: svc.name, slots: out };
      }
    }
    return { service: svc.name, slots: out };
  }

  openNow() {
    const { y, m, d, minutes } = localParts(this.now(), this.b.timezone);
    const hours = this.b.hours[WEEKDAYS[dateAt(y, m, d, 0).weekday]];
    return Boolean(hours && minutes >= toMin(hours[0]) && minutes < toMin(hours[1]));
  }

  /** Tool: check_availability */
  checkAvailability({ service, day } = {}) {
    const svc = this.service(service);
    if (service && !svc) return { ok: false, error: `Unknown service "${service}"`, services: this.b.services.map((s) => s.name) };
    const res = this.freeSlots({ service, day, limit: 4 });
    if (!res.slots.length) return { ok: true, service: res.service, slots: [], note: "No free times on that day. Offer another day." };
    return { ok: true, ...res };
  }

  /** Tool: book_appointment */
  async book({ name, service, slot, phone }, caller) {
    const svc = this.service(service);
    if (!svc) return { ok: false, error: "Ask which service they need.", services: this.b.services.map((s) => s.name) };
    if (!name || String(name).trim().length < 2) return { ok: false, error: "Ask for the caller's name first." };
    const normalized = normalizeSlot(slot);
    if (!normalized) return { ok: false, error: "The time must be one of the slots from check_availability." };
    const date = normalized.split(" ")[0];
    const free = this.freeSlots({ service: svc.id, day: date, limit: 100 }).slots.map((s) => s.slot);
    if (!free.includes(normalized)) {
      return { ok: false, error: "That time is not free. Offer one of these.", slots: free.slice(0, 3).map(spokenSlot) };
    }
    const confirmation = `${(this.b.name.match(/\b[A-Z]/g) ?? ["B"]).join("").slice(0, 2)}-${randomInt(1000, 9999)}`;
    const booking = {
      confirmation,
      name: String(name).trim().slice(0, 80),
      service: svc.name,
      minutes: svc.minutes,
      slot: normalized,
      phone: phone || caller || "",
      createdAt: new Date(this.now()).toISOString(),
    };
    this.store.data.bookings.push(booking);
    this.store.save();
    const text = `${this.b.name}: ${svc.name} booked for ${spokenSlot(normalized)}. Ref ${confirmation}. Reply or call to change it.`;
    const smsSent = await this.sms(booking.phone, text).catch(() => false);
    return { ok: true, confirmation, when: spokenSlot(normalized), service: svc.name, price: svc.price, smsSent };
  }

  /** Tool: take_message */
  takeMessage({ name, callback, message }, caller) {
    if (!message || String(message).trim().length < 3) return { ok: false, error: "Ask what the message is." };
    const entry = {
      name: String(name ?? "").trim().slice(0, 80) || "unknown",
      callback: String(callback ?? "").trim().slice(0, 32) || caller || "",
      message: String(message).trim().slice(0, 1000),
      at: new Date(this.now()).toISOString(),
    };
    this.store.data.messages.push(entry);
    this.store.save();
    return { ok: true, saved: true };
  }
}

/** Accepts "2026-12-07 10:00", "2026-12-07T10:00", with or without seconds. */
export function normalizeSlot(slot) {
  const m = String(slot ?? "").trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})/);
  if (!m) return null;
  return `${m[1]} ${m[2].padStart(2, "0")}:${m[3]}`;
}

/** Tool definitions (OpenAI format). Tags mode describes the same tools in the prompt. */
export const TOOL_DEFS = [
  {
    type: "function",
    function: {
      name: "check_availability",
      description: "Free appointment times. Call before offering or booking any time.",
      parameters: {
        type: "object",
        properties: {
          service: { type: "string", description: "Service id or name" },
          day: { type: "string", description: "today, tomorrow, a weekday name, or YYYY-MM-DD" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "book_appointment",
      description: "Book a time the caller agreed to. Use a slot value returned by check_availability.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          service: { type: "string" },
          slot: { type: "string", description: "YYYY-MM-DD HH:MM exactly as returned" },
        },
        required: ["name", "service", "slot"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "take_message",
      description: "Save a message for the team.",
      parameters: {
        type: "object",
        properties: { name: { type: "string" }, callback: { type: "string" }, message: { type: "string" } },
        required: ["message"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "transfer_to_human",
      description: "Connect the caller to a person. Use when they ask for a person, or you cannot help.",
      parameters: { type: "object", properties: { reason: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "end_call",
      description: "Hang up after you have said goodbye.",
      parameters: { type: "object", properties: {} },
    },
  },
];
