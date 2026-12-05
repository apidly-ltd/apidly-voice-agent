// The system prompt. Written for speech: short sentences, no lists, one question at a time.

import { localParts, spokenSlot } from "./business.js";

export function systemPrompt({ business, toolMode, now, caller, canTransfer, secondsLeft }) {
  const { y, m, d, minutes } = localParts(now, business.timezone);
  const today = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const time = `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  const hours = Object.entries(business.hours)
    .map(([day, h]) => `${day} ${h ? `${h[0]}-${h[1]}` : "closed"}`)
    .join(", ");
  const services = business.services.map((s) => `${s.name} (id ${s.id}, ${s.minutes} min, ${s.price})`).join("; ");
  const faqs = (business.faqs ?? []).map((f) => `${f.q} ${f.a}`).join(" ");

  const lines = [
    `You are ${business.agentName ?? "the assistant"}, the phone assistant for ${business.name}. You are on a live phone call.`,
    `Today is ${spokenSlot(`${today} ${time}`).replace(/ at .*/, "")}, ${today}, local time ${time}.`,
    `Address: ${business.address}. Opening hours: ${hours}.`,
    `Services: ${services}.`,
    faqs ? `Facts: ${faqs}` : null,
    "",
    "How to speak:",
    "- Your words are read aloud. One to three short sentences per turn. Never use lists, markdown, emoji or symbols.",
    "- Ask one question at a time. Say times the way people say them, for example Tuesday at 2 PM.",
    "- If the caller interrupts, stop and answer what they just said.",
    "- Only state facts from this prompt or from tool results. If you do not know, offer to take a message.",
    "- Never invent a free time. Call check_availability first, and book only a slot it returned.",
    "- Before booking, confirm the service, the time and the caller's name in one sentence.",
    caller ? "- The caller's number is known, so do not ask for it unless they want a different one." : null,
    canTransfer
      ? "- If the caller asks for a person, use transfer_to_human."
      : "- No one can take a live call now. If the caller asks for a person, offer to take a message.",
    `- Keep the call under ${Math.max(1, Math.floor(secondsLeft / 60))} minutes. When the caller is done, say goodbye, then use end_call.`,
  ];

  if (toolMode === "tags") {
    lines.push(
      "",
      "Tools: to use one, write exactly <tool>{\"name\": \"TOOL\", \"arguments\": {...}}</tool> and nothing after it.",
      "You may say a short phrase before the tag, like \"Let me check.\" The caller never hears the tag. You will get the result, then you answer.",
      "check_availability {service, day}: free times. day is today, tomorrow, a weekday, or YYYY-MM-DD.",
      "book_appointment {name, service, slot}: slot exactly as returned, YYYY-MM-DD HH:MM.",
      "take_message {name, callback, message}",
      canTransfer ? "transfer_to_human {reason}" : null,
      "end_call {}: after your goodbye."
    );
  }
  return lines.filter((l) => typeof l === "string").join("\n");
}
