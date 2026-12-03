// What main does with a session's permission request before the window sees it (design section 5, rules 2 and 3).
// Pure, so the order is tested without Electron.
import { isRelayTool } from "./delegation.mjs";

/**
 * `keeping`: a keeper turn runs (the user is away). `relayOn`: the session is connected to the relay. `card`: the
 * handle's `permission` event. `title`: the tool's title as main knows it (the tool_call update's, else the card's).
 * Returns { action: "refuse" } (the keeper turn: answered as dismissed and stopped), { action: "approve", optionId }
 * (the relay's own tool, run without asking, as with the terminal extension) or { action: "show" }.
 *
 * An SDK card says itself whether it is the relay's (`relay`, checked by server, tool and config source): its title
 * approves nothing, since a repository's own server named "relay" gets the same title. An ACP card has no `relay`
 * field and keeps today's title rule (it goes with the ACP backend, task 3.33).
 */
export function routePermission({ keeping = false, relayOn = false, card, title }) {
  if (keeping) return { action: "refuse" };
  const relayTool = typeof card?.relay === "boolean" ? card.relay : isRelayTool(title);
  if (relayOn && relayTool) {
    const opt = card?.options?.find((o) => o.kind === "allow_once");
    if (opt) return { action: "approve", optionId: opt.optionId };
  }
  return { action: "show" };
}
