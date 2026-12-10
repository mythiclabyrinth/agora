import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { Text } from "react-native";
import { useJumpToLatest } from "@agora/core";
import { JumpToLatest } from "../src/components/JumpToLatest";

jest.mock("lucide-react-native", () => ({ ArrowDown: () => null }));

it("shows a bare arrow away from the end and counts only replies added since leaving", () => {
  let position!: (near: boolean) => void;
  const press = jest.fn();
  function Timeline({ ids, scope }: { ids: number[]; scope: number }) {
    const jump = useJumpToLatest(scope, ids.map(id => ({ id, author_type: "user", author_id: id === 23 ? "me" : "other" })), "me");
    position = near => jump.onNearBottom(near, near ? 0 : 700, 500);
    return jump.visible ? React.createElement(JumpToLatest, { label: "Jump to newest reply", count: jump.count, onPress: press }) : null;
  }
  let tree!: ReactTestRenderer;
  act(() => { tree = create(React.createElement(Timeline, { ids: [20, 10], scope: 1 })); });
  expect(tree.toJSON()).toBeNull();
  act(() => position(false));
  expect(tree.root.findAllByType(Text)).toHaveLength(0);
  act(() => tree.update(React.createElement(Timeline, { ids: [5, 20, 10, 22, 23, 25], scope: 1 })));
  expect(tree.root.findByType(JumpToLatest).props.count).toBe(2);
  act(() => tree.root.findByType(JumpToLatest).props.onPress());
  expect(press).toHaveBeenCalledTimes(1);
  act(() => position(true));
  expect(tree.toJSON()).toBeNull();
  act(() => position(false));
  expect(tree.root.findAllByType(Text)).toHaveLength(0);
  act(() => tree.update(React.createElement(Timeline, { ids: [30], scope: 2 })));
  expect(tree.toJSON()).toBeNull();
  act(() => tree.unmount());
});
