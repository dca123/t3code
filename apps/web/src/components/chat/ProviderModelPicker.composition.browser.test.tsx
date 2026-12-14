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
const pi = ProviderInstanceId.make("pi");
const piT3 = ProviderInstanceId.make("piT3");
const antigravity = ProviderInstanceId.make("antigravity");
const work = EnvironmentId.make("work");
const personal = EnvironmentId.make("personal");
const antigravityFirst = EnvironmentId.make("antigravity-first");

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

it("uses the environment's composer order for equivalent Opus routes without overriding relevance or favorites", async () => {
  const piModel = {
    slug: "litellm/claude-opus-5-5",
    name: "Claude Opus 5.5",
    subProvider: "LiteLLM",
    isCustom: false,
    capabilities: null,
  };
  const otherPiModel = {
    slug: "gateway/unscoped",
    name: "Outside Pi scope",
    isCustom: false,
    capabilities: null,
  };
  const antigravityModel = {
    slug: "claude-opus-5-5",
    name: piModel.name,
    isCustom: false,
    capabilities: null,
  };
  const exactOpusModel = {
    slug: "claude-opus-5",
    name: "Claude Opus 5",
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
    readyProvider(antigravity, "antigravity", [antigravityModel, exactOpusModel]),
    ...[pi, piT3].map((id) => ({
      ...readyProvider(id, "pi", [piModel, otherPiModel]),
      composerModelIds: [piModel.slug],
    })),
  ]);
  const modelOptionsByInstance = new Map([
    [instanceId, [codexModel]],
    [pi, [otherPiModel]],
    [piT3, [otherPiModel]],
    [antigravity, [antigravityModel, exactOpusModel]],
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
        { key: "ctrl+2", command: "modelPicker.jump.2" },
      ])}
      effortColumn={
        <button type="button" data-effort-level aria-checked="true">
          High
        </button>
      }
      onInstanceModelChange={pick}
    />
  );
  const composerOrder = new Map([
    [work, [piT3]],
    [personal, [pi, antigravity]],
    [antigravityFirst, [antigravity, pi]],
  ]);
  let favorites: ReturnType<typeof useEnvironmentModelPreferences>["favorites"] = [];
  const preferences = vi.mocked(useEnvironmentModelPreferences);
  preferences.mockImplementation((id) => ({
    composerProviderInstances: id === null ? null : (composerOrder.get(id) ?? null),
    favorites,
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
      .element(page.getByRole("option", { name: exactOpusModel.name, exact: true }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("button", { name: codexModel.name })).toBeVisible();

    await screen.rerender(picker(personal));
    await page.getByRole("button", { name: codexModel.name }).click();
    const search = page.getByPlaceholder("Search models...");
    const firstOption = page.getByRole("option").first();
    const piRoute = "Claude Opus 5.5, Pi";
    const antigravityRoute = "Claude Opus 5.5, Antigravity";
    await search.fill("opus");
    await expect
      .element(page.getByRole("option", { name: antigravityRoute, exact: true }))
      .toBeVisible();
    await expect.element(firstOption).toHaveAccessibleName(piRoute);
    await userEvent.keyboard("{Control>}1{/Control}");
    expect(pick).toHaveBeenCalledExactlyOnceWith(pi, piModel.slug);
    await expect.element(page.getByRole("button", { name: "High" })).toHaveFocus();
    await userEvent.keyboard("{Control>}2{/Control}");
    expect(pick).toHaveBeenLastCalledWith(antigravity, antigravityModel.slug);

    await search.fill("");
    await expect.element(firstOption).toHaveAccessibleName(piRoute);
    await expect
      .element(page.getByRole("option", { name: exactOpusModel.name, exact: true }))
      .toBeVisible();
    await search.fill(exactOpusModel.name);
    await expect.element(firstOption).toHaveAccessibleName(exactOpusModel.name);
    await expect.element(page.getByRole("option", { name: piRoute, exact: true })).toBeVisible();

    await screen.rerender(picker(antigravityFirst));
    await search.fill("opus");
    await expect.element(firstOption).toHaveAccessibleName(antigravityRoute);
    await search.fill("");
    await expect.element(firstOption).toHaveAccessibleName(antigravityRoute);

    favorites = [{ provider: pi, model: piModel.slug }];
    await screen.rerender(picker(antigravityFirst));
    await expect.element(firstOption).toHaveAccessibleName(piRoute);
    await search.fill(piModel.name);
    await expect.element(firstOption).toHaveAccessibleName(piRoute);
  } finally {
    preferences.mockRestore();
  }
});
