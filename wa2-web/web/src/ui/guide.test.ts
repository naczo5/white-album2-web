import { describe, expect, it } from "vitest";
import { newSave } from "../engine/save";
import type { FlowData } from "../engine/types";
import { renderGuide } from "./guide";

const guide = {
  endings: [{ id: "ending-a", chapter: "intro", name: "Hidden ending", unlock: "Secret route", status: "EXPERT_SOURCED" }],
  recommended_order: ["ending-a"],
};
const flow = { nodes: [] } as unknown as FlowData;

function render(spoiler: boolean, seen = false): string {
  const el = { innerHTML: "", querySelector: () => null } as unknown as HTMLElement;
  const save = newSave("test", { script: "1001", event: 0 });
  if (seen) save.endings.push("ending-a");
  renderGuide(el, flow, guide, save, spoiler, () => {});
  return el.innerHTML;
}

describe("guide spoiler protection", () => {
  it("hides unreached ending names and route details in both lists", () => {
    const html = render(false);
    expect(html).not.toContain("Hidden ending");
    expect(html).not.toContain("Secret route");
    expect(html).toContain("The recommended order contains spoilers");
    expect(html).toContain("Unseen endings are hidden");
  });
  it("reveals seen endings and permits opting into spoilers", () => {
    for (const html of [render(false, true), render(true)]) {
      expect(html).toContain("Hidden ending");
      expect(html).toContain("Secret route");
    }
  });
});
