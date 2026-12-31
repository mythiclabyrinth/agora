import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fireEvent, fn, userEvent, waitFor, within } from "storybook/test";
import { currentPlatform, useMe } from "@agora/core";
import { fixtureMe } from "@agora/core/testing/fixtures";
import { useUiState } from "../state/ui";
import { AiSettingsPane } from "./AiSettingsPane";
import { SearchPane } from "./SearchPane";

const emptySettings = {
  voice: {
    stt_enabled: true,
    tts_enabled: true,
    available: false,
    stt_available: false,
    tts_available: false,
    stt_provider: "openai",
    tts_provider: "openai",
    api_key: { configured: false, hint: null, source: "none" },
    stt_model: { value: "gpt-4o-mini-transcribe", source: "default" },
    stt_models: {
      openai: { value: "gpt-4o-mini-transcribe", source: "default" },
      groq: { value: "whisper-large-v3-turbo", source: "default" },
    },
    suggested_stt_models: ["gpt-4o-mini-transcribe", "whisper-1"],
    suggested_stt_models_by_provider: {
      openai: ["gpt-4o-mini-transcribe", "whisper-1"],
      groq: ["whisper-large-v3-turbo", "whisper-large-v3", "distil-whisper-large-v3-en"],
    },
    stt_providers: [
      { id: "openai", label: "OpenAI" },
      { id: "groq", label: "Groq" },
    ],
    tts_providers: [
      { id: "openai", label: "OpenAI" },
      { id: "groq", label: "Groq" },
    ],
    tts_model: { value: "gpt-4o-mini-tts", source: "default" },
    tts_models: {
      openai: { value: "gpt-4o-mini-tts", source: "default" },
      groq: { value: "canopylabs/orpheus-v1-english", source: "default" },
    },
    tts_voice: { value: "alloy", source: "default" },
    tts_voices: {
      openai: { value: "alloy", source: "default" },
      groq: { value: "autumn", source: "default" },
    },
    tts_accent: { value: "american", source: "default" },
    tts_accents: [
      { id: "american", label: "American English" },
      { id: "british", label: "British English" },
      { id: "arabic", label: "Arabic (Saudi)" },
    ],
    suggested_tts_models: ["gpt-4o-mini-tts", "tts-1", "tts-1-hd"],
    suggested_tts_models_by_provider: {
      openai: ["gpt-4o-mini-tts", "tts-1", "tts-1-hd"],
      groq: ["canopylabs/orpheus-v1-english", "canopylabs/orpheus-arabic-saudi"],
    },
    suggested_tts_voices: ["alloy", "ash", "ballad", "coral", "echo", "fable", "onyx", "nova", "sage", "shimmer", "verse"],
    suggested_tts_voices_by_provider: {
      openai: ["alloy", "ash", "ballad", "coral", "echo", "fable", "onyx", "nova", "sage", "shimmer", "verse"],
      groq: ["autumn", "diana", "hannah", "austin", "daniel", "troy"],
    },
    suggested_tts_voice_options: [
      { id: "alloy", label: "Alloy — neutral" },
      { id: "ash", label: "Ash — male" },
      { id: "ballad", label: "Ballad — male" },
      { id: "coral", label: "Coral — female" },
      { id: "echo", label: "Echo — male" },
      { id: "fable", label: "Fable — male" },
      { id: "onyx", label: "Onyx — male" },
      { id: "nova", label: "Nova — female" },
      { id: "sage", label: "Sage — neutral" },
      { id: "shimmer", label: "Shimmer — female" },
      { id: "verse", label: "Verse — male" },
    ],
    suggested_tts_voice_options_by_provider: {
      openai: [
        { id: "alloy", label: "Alloy — neutral" },
        { id: "ash", label: "Ash — male" },
        { id: "fable", label: "Fable — male" },
        { id: "nova", label: "Nova — female" },
        { id: "shimmer", label: "Shimmer — female" },
      ],
      groq: [
        { id: "autumn", label: "Autumn — female" },
        { id: "troy", label: "Troy — male" },
      ],
    },
  },
  search: {
    enabled: true,
    available: false,
    provider: "anthropic",
    providers: [
      { id: "anthropic", label: "Anthropic (API key)" },
      { id: "openai", label: "OpenAI (API key)" },
      { id: "codex", label: "Codex OAuth" },
    ],
    model: { value: "claude-sonnet-5", source: "default" },
    models: {
      anthropic: { value: "claude-sonnet-5", source: "default" },
      openai: { value: "gpt-4.1-mini", source: "default" },
      codex: { value: "gpt-6-sol", source: "default" },
    },
    suggested_models: ["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5-20251001"],
    suggested_models_by_provider: {
      anthropic: ["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5-20251001"],
      openai: ["gpt-4.1-mini", "gpt-4.1", "gpt-4o", "gpt-4o-mini"],
      codex: [
        "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.4", "gpt-5.4-mini",
        "gpt-5.3-codex-spark", "codex-auto-review",
      ],
    },
  },
  jarvis: {
    enabled: true,
    available: false,
    provider: "codex",
    providers: [
      { id: "codex", label: "ChatGPT (Codex sign-in)" },
      { id: "openai", label: "OpenAI" },
      { id: "anthropic", label: "Anthropic" },
    ],
    model: { value: "gpt-6-sol", source: "default" },
    models: {
      codex: { value: "gpt-6-sol", source: "default" },
      openai: { value: "gpt-4.1-mini", source: "default" },
      anthropic: { value: "claude-sonnet-5", source: "default" },
    },
    suggested_models_by_provider: {
      codex: ["gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol"],
      openai: ["gpt-4.1-mini", "gpt-4.1", "gpt-4o", "gpt-4o-mini"],
      anthropic: ["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5-20251001"],
    },
    credentials: { codex: false, openai: false, anthropic: false },
  },
  credentials: {
    openai: { configured: false, hint: null, source: "none" },
    groq: { configured: false, hint: null, source: "none" },
    anthropic: { configured: false, hint: null, source: "none" },
    oauth: {
      configured: false,
      source: "none",
      hint: null,
      account_id: null,
      redirect_uri: "http://localhost:1455/auth/callback",
    },
  },
};

const configuredSettings = {
  voice: {
    ...emptySettings.voice,
    available: true,
    stt_available: true,
    tts_available: true,
    api_key: { configured: true, hint: "sk-a…mnop", source: "config" },
    tts_voice: { value: "shimmer", source: "config" },
  },
  search: {
    ...emptySettings.search,
    available: true,
    model: { value: "claude-haiku-4-5-20251001", source: "config" },
    models: {
      ...emptySettings.search.models,
      anthropic: { value: "claude-haiku-4-5-20251001", source: "config" },
    },
  },
  credentials: {
    openai: { configured: true, hint: "sk-a…mnop", source: "config" },
    groq: { configured: false, hint: null, source: "none" },
    anthropic: { configured: true, hint: "ant-…here", source: "env" },
    oauth: emptySettings.credentials.oauth,
  },
  jarvis: {
    ...emptySettings.jarvis,
    available: true,
    provider: "anthropic",
    model: { value: "claude-sonnet-5", source: "default" },
    credentials: { codex: false, openai: true, anthropic: true },
  },
};

const putAi = fn(async (_body: unknown) => configuredSettings);
const testAi = fn(async () => ({ ok: true, provider: "openai" }));

const meta = {
  title: "Web/Connected/Instance settings",
  component: AiSettingsPane,
  parameters: {
    apiRoutes: {
      "GET /api/me": { ...fixtureMe, instance_admin: true },
      "GET /api/instance/ai": emptySettings,
      "PUT /api/instance/ai": putAi,
      "POST /api/instance/ai/test": testAi,
      "GET /api/instance/ai/codex/oauth/status": { status: "idle" },
    },
    setup: () => {
      putAi.mockClear();
      testAi.mockClear();
      useUiState.setState({ panel: "settings" });
    },
  },
} satisfies Meta<typeof AiSettingsPane>;

export default meta;
type Story = StoryObj<typeof meta>;

function MemberLoadedProbe() {
  const me = useMe().data;
  return me && !me.instance_admin ? <span data-testid="settings-member-loaded" hidden /> : null;
}

export const MemberSettings: Story = {
  render: () => <><AiSettingsPane /><MemberLoadedProbe /></>,
  parameters: { apiRoutes: { "GET /api/me": { ...fixtureMe, instance_admin: false } } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByTestId("settings-member-loaded");
    await waitFor(() => expect(canvas.getAllByRole("tab").map(tab => tab.textContent)).toEqual(["Appearance", "Keyboard", "Notifications"]));
    await expect(canvas.findByText("Make yourself at home")).resolves.toBeVisible();
    expect(canvas.queryByRole("tab", { name: "Features" })).not.toBeInTheDocument();
    expect(canvas.queryByRole("tab", { name: "Credentials" })).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole("radio", { name: /Light/ }));
    expect(document.documentElement.dataset.theme).toBe("light");
  },
};

export const SearchOverSettings: Story = {
  parameters: { apiRoutes: { ...meta.parameters.apiRoutes, "GET /api/groups": { groups: [] } } },
  render: () => <><AiSettingsPane /><SearchPane /></>,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.findByText("Make yourself at home")).resolves.toBeVisible();
    useUiState.getState().setSearchOpen(true);
    const input = await canvas.findByPlaceholderText("Search messages, channels, groups…");
    await userEvent.click(input);
    await userEvent.keyboard("{Escape}");
    expect(useUiState.getState().searchOpen).toBe(false);
    expect(useUiState.getState().panel).toBe("settings");
    await waitFor(() => expect(canvas.getByRole("dialog", { name: "Settings" })).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    expect(useUiState.getState().panel).toBeNull();
  },
};

export const KeyboardCaptureKeepsSettingsOpen: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("tab", { name: "Keyboard" }));
    const change = await canvas.findByRole("button", { name: "Change Search conversations shortcut" });
    await userEvent.click(change);
    await userEvent.keyboard("{Escape}");
    expect(useUiState.getState().panel).toBe("settings");
    await userEvent.click(change);
    fireEvent.keyDown(change, { key: "u", code: "KeyU", [currentPlatform() === "mac" ? "metaKey" : "ctrlKey"]: true, shiftKey: true });
    await expect(canvas.findByRole("alertdialog", { name: "Shortcut conflict" })).resolves.toBeVisible();
    await waitFor(() => expect(canvas.getByRole("button", { name: "Cancel" })).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    expect(canvas.queryByRole("alertdialog", { name: "Shortcut conflict" })).toBeNull();
    expect(useUiState.getState().panel).toBe("settings");
  },
};

export const Empty: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.findByText("Settings")).resolves.toBeVisible();
    await expect(canvas.findByRole("tab", { name: "Features" })).resolves.toBeVisible();
    await userEvent.click(canvas.getByRole("tab", { name: "Features" }));
    await expect(canvas.findByDisplayValue(/Anthropic \(API key\)/)).resolves.toBeVisible();
    await userEvent.click(canvas.getByRole("tab", { name: "Credentials" }));
    await expect(canvas.findByText("API keys")).resolves.toBeVisible();
    await expect(canvas.findByText("OPENAI API KEY")).resolves.toBeVisible();
    await expect(canvas.findByText("GROQ API KEY")).resolves.toBeVisible();
    await expect(canvas.findByText("ANTHROPIC API KEY")).resolves.toBeVisible();
    await expect(canvas.findByRole("button", { name: "Connect account" })).resolves.toBeVisible();
    await expect(canvas.findByText("OpenAI Codex")).resolves.toBeVisible();
    await expect(canvas.findByText("not connected")).resolves.toBeVisible();
  },
};

export const NotificationsTab: Story = {
  render: () => <><AiSettingsPane /><MemberLoadedProbe /></>,
  parameters: {
    apiRoutes: { ...meta.parameters.apiRoutes, "GET /api/me": { ...fixtureMe, instance_admin: false } },
    setup: () => {
      useUiState.setState({ panel: "settings", soundEnabled: true, soundVolume: 70 });
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByTestId("settings-member-loaded");
    await waitFor(() => expect(canvas.getAllByRole("tab").map(tab => tab.textContent)).toEqual(["Appearance", "Keyboard", "Notifications"]));
    await userEvent.click(canvas.getByRole("tab", { name: "Notifications" }));
    const toggle = await canvas.findByRole("checkbox", { name: "Sound for new messages" });
    const slider = canvas.getByRole("slider", { name: "Chime volume" }) as HTMLInputElement;
    const testButton = canvas.getByRole("button", { name: "Test" });
    expect(canvas.getByText("Saved in this browser or app only. Other browsers and Agorbis apps keep their own setting.")).toBeVisible();
    expect(toggle).toBeChecked();
    expect(slider.value).toBe("70");
    await fireEvent.change(slider, { target: { value: "40" } });
    expect(localStorage.getItem("agora_sound_volume")).toBe("40");
    expect(canvas.getByText("40%")).toBeVisible();
    await userEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(slider).toBeDisabled();
    expect(testButton).toBeDisabled();
    expect(localStorage.getItem("agora_sound_enabled")).toBe("0");
    await userEvent.click(toggle);
    expect(toggle).toBeChecked();
    expect(localStorage.getItem("agora_sound_enabled")).toBe("1");
  },
};

export const NotificationsTabAdmin: Story = {
  parameters: {
    setup: () => {
      useUiState.setState({ panel: "settings", soundEnabled: true });
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("tab", { name: "Credentials" });
    expect(canvas.getAllByRole("tab").map(tab => tab.textContent)).toEqual([
      "Appearance", "Keyboard", "Notifications", "Workspace", "Features", "Credentials",
    ]);
    await userEvent.click(canvas.getByRole("tab", { name: "Notifications" }));
    const toggle = await canvas.findByRole("checkbox", { name: "Sound for new messages" });
    expect(toggle).toBeChecked();
    await userEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(localStorage.getItem("agora_sound_enabled")).toBe("0");
    await userEvent.click(toggle);
    expect(toggle).toBeChecked();
    expect(localStorage.getItem("agora_sound_enabled")).toBe("1");
  },
};

const envBackedSettings = {
  voice: {
    ...emptySettings.voice,
    stt_enabled: false,
    tts_enabled: false,
    available: false,
    stt_available: false,
    tts_available: false,
    api_key: { configured: true, hint: "sk-p…9f2c", source: "env" },
  },
  search: {
    ...emptySettings.search,
    available: true,
    model: { value: "claude-opus-5", source: "env" },
    models: {
      ...emptySettings.search.models,
      anthropic: { value: "claude-opus-5", source: "env" },
    },
  },
  credentials: {
    openai: { configured: true, hint: "sk-p…9f2c", source: "env" },
    groq: { configured: false, hint: null, source: "none" },
    anthropic: { configured: true, hint: "ant-…here", source: "env" },
    oauth: emptySettings.credentials.oauth,
  },
};

export const InheritedFromEnv: Story = {
  parameters: {
    apiRoutes: {
      "GET /api/me": { ...fixtureMe, instance_admin: true },
      "GET /api/instance/ai": envBackedSettings,
      "PUT /api/instance/ai": putAi,
      "POST /api/instance/ai/test": testAi,
      "GET /api/instance/ai/codex/oauth/status": { status: "idle" },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("tab", { name: "Credentials" }));
    // Env-backed keys show Test but not Clear (Clear only clears config-stored keys).
    await expect(canvas.findAllByRole("button", { name: "Test" })).resolves.toHaveLength(2);
    await expect(canvas.queryByRole("button", { name: "Clear" })).toBeNull();
    await expect(canvas.queryByText(/from server environment/)).toBeNull();
    await expect(canvas.queryByText(/saved in instance settings/)).toBeNull();
  },
};

export const Configured: Story = {
  parameters: {
    apiRoutes: {
      "GET /api/me": { ...fixtureMe, instance_admin: true },
      "GET /api/instance/ai": configuredSettings,
      "PUT /api/instance/ai": putAi,
      "POST /api/instance/ai/test": testAi,
      "GET /api/instance/ai/codex/oauth/status": { status: "idle" },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("tab", { name: "Credentials" }));
    await expect(canvas.queryByText(/sk-a…mnop/)).toBeNull();
    await expect(canvas.queryByText(/from server environment/)).toBeNull();
    await expect(canvas.queryByText(/saved in instance settings/)).toBeNull();
    const testButtons = canvas.getAllByRole("button", { name: "Test" });
    await userEvent.click(testButtons[0]);
    await expect(testAi).toHaveBeenCalledWith({ provider: "openai" });
    await userEvent.click(testButtons[1]);
    await expect(testAi).toHaveBeenCalledWith({ provider: "anthropic" });
    await expect(canvas.getByRole("button", { name: "Clear" })).toBeVisible();
  },
};

export const ConfiguredFeatures: Story = {
  parameters: Configured.parameters,
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole("tab", { name: "Features" }));
  },
};
export const ConfiguredCredentials: Story = {
  parameters: Configured.parameters,
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole("tab", { name: "Credentials" }));
  },
};

export const JarvisSection: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("tab", { name: "Features" }));
    const section = within(await canvas.findByRole("group", { name: "Jarvis settings" }));
    // Its own switch, independent of Ask AI's.
    const toggle = section.getByRole("checkbox", { name: "Enabled" });
    expect(toggle).toBeChecked();
    expect(section.getByRole("combobox", { name: "Jarvis provider" })).toHaveDisplayValue("ChatGPT (Codex sign-in)");
    expect(section.getByRole("combobox", { name: "Jarvis model" })).toHaveDisplayValue("gpt-6-sol");
    expect(section.getByText(/Voice settings/)).toBeVisible();
    // No ChatGPT sign-in yet: say so, and hop to Credentials.
    expect(section.getByText(/No ChatGPT account is connected yet/)).toBeVisible();
    await userEvent.click(section.getByRole("button", { name: "Open Credentials" }));
    await expect(canvas.findByText("OpenAI Codex")).resolves.toBeVisible();
    expect(canvas.getByRole("tab", { name: "Credentials" })).toHaveAttribute("aria-selected", "true");
    // Back on Features, provider and switch save Jarvis's own settings.
    await userEvent.click(canvas.getByRole("tab", { name: "Features" }));
    const again = within(await canvas.findByRole("group", { name: "Jarvis settings" }));
    await userEvent.selectOptions(again.getByRole("combobox", { name: "Jarvis provider" }), "anthropic");
    await waitFor(() => expect(putAi).toHaveBeenCalledWith({ jarvis: { provider: "anthropic" } }));
    // Speaking speed: 1× until picked; saves on its own.
    const speed = again.getByRole("combobox", { name: "Jarvis speaking speed" });
    expect(speed).toHaveDisplayValue("1× (normal)");
    await userEvent.selectOptions(speed, "1.5");
    await waitFor(() => expect(putAi).toHaveBeenCalledWith({ jarvis: { speech_rate: 1.5 } }));
    await userEvent.click(again.getByRole("checkbox", { name: "Enabled" }));
    await waitFor(() => expect(putAi).toHaveBeenCalledWith({ jarvis: { enabled: false } }));
  },
};

export const JarvisSectionConfigured: Story = {
  parameters: Configured.parameters,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("tab", { name: "Features" }));
    const section = within(await canvas.findByRole("group", { name: "Jarvis settings" }));
    expect(section.getByRole("combobox", { name: "Jarvis provider" })).toHaveDisplayValue("Anthropic");
    expect(section.queryByRole("button", { name: "Open Credentials" })).toBeNull();
    await userEvent.selectOptions(section.getByRole("combobox", { name: "Jarvis model" }), "claude-opus-5");
    await waitFor(() => expect(putAi).toHaveBeenCalledWith({ jarvis: { model: "claude-opus-5", model_provider: "anthropic" } }));
  },
};
