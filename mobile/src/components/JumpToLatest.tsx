import { typography, weight } from "../lib/theme";
import React from "react";
import { Pressable, Text } from "react-native";
import { ArrowDown } from "lucide-react-native";
import { Icon } from "./Icon";
import { createThemedStyles, useAppTheme } from "../lib/useTheme";

export const JUMP_RAIL_INSET = 64;

export function JumpToLatest({ label, count, onPress }: { label: string; count: number; onPress: () => void }) {
  const styles = useStyles();
  const { colors } = useAppTheme();
  return <Pressable accessibilityRole="button" accessibilityLabel={count > 0 ? `${label}, ${count} new` : label}
    style={styles.button} onPress={onPress}>
    <Icon icon={ArrowDown} color={colors.onAccent} size={20} />
    {count > 0 && <Text style={styles.count}>{count}</Text>}
  </Pressable>;
}

const useStyles = createThemedStyles(({ colors }) => ({
  button: { position: "absolute", right: 12, bottom: 10, minWidth: 44, minHeight: 44, borderRadius: 22,
    paddingHorizontal: 10, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4,
    backgroundColor: colors.accent },
  count: { color: colors.onAccent, fontSize: typography.meta.fontSize, fontWeight: weight.semibold },
}));
