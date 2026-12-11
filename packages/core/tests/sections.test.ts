import { expect, it } from "vitest";
import { fixtureAgentMessage, fixtureRootMessage } from "../testing/fixtures";
import { conversationSections } from "../src/lib/sections";

it("marks historical and new scheduled sections only for their human author", () => {
  const scheduled = { ...fixtureRootMessage, meta: { scheduled: true } };
  const rows = [scheduled, { ...fixtureRootMessage, id: 43 },
    { ...scheduled, id: 44, author_id: "alice" },
    { ...fixtureAgentMessage, id: 45, author_id: "tom", meta: scheduled.meta }];
  const colors = new Map([["tom", "red"]]);
  expect(conversationSections(rows, colors, "tom").filter(s => s.ownScheduled).map(s => s.mid)).toEqual([scheduled.id]);
  expect(conversationSections(rows, colors).some(s => s.ownScheduled)).toBe(false);
});
