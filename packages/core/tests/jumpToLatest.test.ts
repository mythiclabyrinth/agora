import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it } from "vitest";
import { useJumpToLatest } from "../src/lib/useJumpToLatest";

it("counts from leaving the bottom across threshold crossings, page loads and reordered replies", () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let result!: ReturnType<typeof useJumpToLatest>;
  function Timeline({ ids, scope }: { ids: number[]; scope: string }) {
    result = useJumpToLatest(scope, ids.map(id => ({
      id, author_type: "user", author_id: id === 22 ? "me" : "reader",
    })), "me");
    return null;
  }
  const view = (ids: number[], scope = "first") => createElement(Timeline, { ids, scope });
  let tree!: ReactTestRenderer;
  act(() => { tree = create(view([20, 10])); });
  const scroll = (near: boolean, distance: number, height = 500) =>
    act(() => result.onNearBottom(near, distance, height));
  try {
    scroll(false, 100);
    expect(result.visible).toBe(false);
    act(() => tree.update(view([5, 20, 10, 21, 22])));
    expect(result.visible).toBe(true);
    expect(result.count).toBe(1);
    scroll(false, 500);
    expect(result.visible).toBe(true);
    expect(result.count).toBe(1);
    scroll(true, 0);
    scroll(false, 299, 200);
    expect(result.visible).toBe(false);
    scroll(false, 300, 200);
    expect(result.visible).toBe(true);
    expect(result.count).toBe(0);
    act(() => tree.update(view([50], "second")));
    expect(result.visible).toBe(false);
    expect(result.count).toBe(0);
  } finally {
    act(() => tree.unmount());
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  }
});

it("shows channel unreads below the distance threshold and hides when they clear", () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let result!: ReturnType<typeof useJumpToLatest>;
  function Channel({ unread }: { unread: number }) {
    result = useJumpToLatest("channel", undefined, undefined, unread);
    return null;
  }
  let tree!: ReactTestRenderer;
  act(() => { tree = create(createElement(Channel, { unread: 3 })); });
  try {
    act(() => result.onNearBottom(false, 100, 500));
    expect(result.visible).toBe(true);
    expect(result.count).toBe(3);
    act(() => tree.update(createElement(Channel, { unread: 0 })));
    expect(result.visible).toBe(false);
    expect(result.count).toBe(0);
  } finally {
    act(() => tree.unmount());
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  }
});
