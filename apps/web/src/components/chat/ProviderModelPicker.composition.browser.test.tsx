import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingsConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { useEnvironmentModelPreferences } from "../../hooks/useSettings";
import { ProviderModelPicker } from "./ProviderModelPicker";

vi.mock("../../hooks/useSettings", { spy: true });

const instanceId = ProviderInstanceId.make("codex");
const pi = ProviderInstanceId.make("piT3");
const gemini = ProviderInstanceId.make("gemini");
const work = EnvironmentId.make("work");
const personal = EnvironmentId.make("personal");

function readyProvider(
  id: ProviderInstanceId,
  driver: string,
  models: ServerProvider["models"],
): ServerProvider {
  return {
    instanceId: id,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models,
    slashCommands: [],
    skills: [],
  };
}

function Picker({ keybindings = [] }: { keybindings?: ResolvedKeybindingsConfig }) {
  const [model, setModel] = useState("original");
  return (
    <>
      <output aria-label="Selected model">{model}</output>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([readyProvider(instanceId, "codex", [])])}
        keybindings={keybindings}
        modelOptionsByInstance={
          new Map([
            [
              instanceId,
              [
                { slug: "original", name: "Original model" },
                { slug: "target", name: "Target model" },
              ],
            ],
          ])
        }
        triggerAriaLabel="Choose model"
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

it("keeps composition keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["Enter", "Escape"]) {
      const event = new KeyboardEvent("keydown", {
        key,
        ...nativeEvent,
        bubbles: true,
        cancelable: true,
      });
      await act(() => search.element().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await expect.element(search).toBeVisible();
      await expect
        .element(screen.getByRole("status", { name: "Selected model" }))
        .toHaveTextContent("original");
    }
  }

  await userEvent.keyboard("{Enter}");
  await expect.element(search).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("target");
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(search).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});

it("shows environment-specific composer routes with Pi scope, exact names, and favorite jumps", async () => {
  const piModel = {
    slug: "gateway/model",
    name: "Gateway Model",
    subProvider: "Gateway",
    isCustom: false,
    capabilities: null,
  };
  const otherPiModel = {
    slug: "gateway/unscoped",
    name: "Outside Pi scope",
    isCustom: false,
    capabilities: null,
  };
  const geminiModel = {
    slug: "gemini/model",
    name: piModel.name,
    isCustom: false,
    capabilities: null,
  };
  const uniqueModel = {
    slug: "gemini/unique",
    name: "Gemini Unique",
    isCustom: false,
    capabilities: null,
  };
  const codexModel = {
    slug: "codex/model",
    name: "Existing Codex model",
    isCustom: false,
    capabilities: null,
  };
  const entries = deriveProviderInstanceEntries([
    readyProvider(instanceId, "codex", [codexModel]),
    { ...readyProvider(pi, "pi", [piModel, otherPiModel]), composerModelIds: [piModel.slug] },
    {
      ...readyProvider(gemini, "acpRegistry", [geminiModel, uniqueModel]),
      displayName: "Gemini",
    },
  ]);
  const modelOptionsByInstance = new Map([
    [instanceId, [codexModel]],
    [pi, [otherPiModel]],
    [gemini, [geminiModel, uniqueModel]],
  ]);
  const pick = vi.fn();
  const picker = (environmentId: EnvironmentId) => (
    <ProviderModelPicker
      environmentId={environmentId}
      activeInstanceId={instanceId}
      model={codexModel.slug}
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={modelOptionsByInstance}
      isComposerOwned
      keybindings={compileResolvedKeybindingsConfig([
        { key: "ctrl+1", command: "modelPicker.jump.1" },
      ])}
      effortColumn={
        <button type="button" data-effort-level aria-checked="true">
          High
        </button>
      }
      onInstanceModelChange={pick}
    />
  );
  const preferences = vi.mocked(useEnvironmentModelPreferences);
  preferences.mockImplementation((id) => ({
    composerProviderInstances: id === work ? [pi] : [pi, gemini],
    favorites: [{ provider: pi, model: piModel.slug }],
    providerModelPreferences: {},
  }));
  try {
    await using screen = await render(picker(work));
    await page.getByRole("button", { name: codexModel.name }).click();
    await expect
      .element(page.getByRole("option", { name: piModel.name, exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("option", { name: otherPiModel.name }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("option", { name: codexModel.name }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("option", { name: uniqueModel.name }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("button", { name: codexModel.name })).toBeVisible();

    await screen.rerender(picker(personal));
    await page.getByRole("button", { name: codexModel.name }).click();
    await expect.element(page.getByRole("option", { name: /Gateway Model.*Pi/ })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /Gateway Model.*Gemini/ })).toBeVisible();
    await expect
      .element(page.getByRole("option", { name: uniqueModel.name, exact: true }))
      .toBeVisible();
    await userEvent.keyboard("{Control>}1{/Control}");
    expect(pick).toHaveBeenCalledExactlyOnceWith(pi, piModel.slug);
    await expect.element(page.getByRole("button", { name: "High" })).toHaveFocus();
    const search = page.getByPlaceholder("Search models...");
    await search.fill("Gemini Unique");
    await expect
      .element(page.getByRole("option", { name: uniqueModel.name, exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("option", { name: /Gateway Model/ }))
      .not.toBeInTheDocument();
  } finally {
    preferences.mockRestore();
  }
});
