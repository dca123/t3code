import "~/index.css";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ServerProvider } from "@t3tools/contracts/server";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { PortalContainerContext } from "../ui/portal-container";
import { ProviderModelPicker } from "./ProviderModelPicker";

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

function Picker({
  keybindings = [],
  onToggleModel,
}: {
  keybindings?: ResolvedKeybindingsConfig;
  onToggleModel?: (instance: ProviderInstanceId, model: string) => void;
}) {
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
        settingLabel="Fallback model"
        {...(onToggleModel ? { onToggleModel } : {})}
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

it("keeps composition, modified and repeated keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Fallback model: Original model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();

  for (const nativeEvent of [
    { isComposing: true },
    { keyCode: 229 },
    { ctrlKey: true },
    { repeat: true },
  ]) {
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
  await page.getByRole("button", { name: "Fallback model: Target model" }).click();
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
    [pi, [piModel, otherPiModel]],
    [piT3, [piModel, otherPiModel]],
    [antigravity, [antigravityModel, exactOpusModel]],
  ]);
  const pick = vi.fn();
  const picker = (
    environmentId: EnvironmentId,
    active = { instanceId, model: codexModel.slug },
  ) => (
    <AppAtomRegistryProvider>
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={active.instanceId}
        model={active.model}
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
    </AppAtomRegistryProvider>
  );
  const composerOrder = new Map([
    [work, [piT3]],
    [personal, [pi, antigravity]],
    [antigravityFirst, [antigravity, pi]],
  ]);
  const settingsAtoms = new Map(
    [...composerOrder].map(([id, composerProviderInstances]) => [
      id,
      Atom.make<typeof DEFAULT_SERVER_SETTINGS | null>({
        ...DEFAULT_SERVER_SETTINGS,
        composerProviderInstances,
      }).pipe(Atom.keepAlive),
    ]),
  );
  const settingsValueAtom = serverEnvironment.settingsValueAtom;
  using _settings = vi
    .spyOn(serverEnvironment, "settingsValueAtom")
    .mockImplementation((id) => settingsAtoms.get(id) ?? settingsValueAtom(id));
  await using screen = await render(picker(work));
  await page.getByRole("button", { name: codexModel.name }).click();
  await expect.element(page.getByRole("option", { name: "Opus 5.5", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: otherPiModel.name }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("option", { name: codexModel.name })).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("option", { name: "Opus 5", exact: true }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: codexModel.name })).toBeVisible();

  await screen.rerender(picker(personal));
  await page.getByRole("button", { name: codexModel.name }).click();
  const search = page.getByPlaceholder("Search models...");
  const firstOption = page.getByRole("option").first();
  const piRoute = "Opus 5.5, Pi";
  const antigravityRoute = "Opus 5.5, Antigravity";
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
  await expect.element(page.getByRole("option", { name: "Opus 5", exact: true })).toBeVisible();
  await search.fill(exactOpusModel.name);
  await expect.element(firstOption).toHaveAccessibleName("Opus 5");
  await expect.element(page.getByRole("option", { name: piRoute, exact: true })).toBeVisible();

  await screen.rerender(picker(antigravityFirst));
  await search.fill("opus");
  await expect.element(firstOption).toHaveAccessibleName(antigravityRoute);
  await search.fill("");
  await expect.element(firstOption).toHaveAccessibleName(antigravityRoute);

  const antigravityFirstSettings = settingsAtoms.get(antigravityFirst)!;
  await act(() =>
    appAtomRegistry.set(antigravityFirstSettings, {
      ...appAtomRegistry.get(antigravityFirstSettings)!,
      favorites: [{ provider: pi, model: piModel.slug }],
    }),
  );
  await expect.element(firstOption).toHaveAccessibleName(piRoute);
  await search.fill(piModel.name);
  await expect.element(firstOption).toHaveAccessibleName(piRoute);
  await search.fill("");
  // With a favorite in the list, the picker opens to favorites until the user chooses otherwise.
  const onlyFavorites = page.getByRole("button", { name: "Favorites only" });
  await expect.element(onlyFavorites).toHaveAttribute("aria-pressed", "true");
  await expect.element(firstOption).toHaveAccessibleName(piRoute);
  await expect
    .element(page.getByRole("option", { name: antigravityRoute }))
    .not.toBeInTheDocument();
  await search.fill("opus");
  await expect.element(page.getByRole("option", { name: antigravityRoute })).toBeVisible();
  await search.fill("");
  await userEvent.keyboard("{Escape}");
  await page.getByRole("button", { name: codexModel.name }).click();
  await expect.element(onlyFavorites).toHaveAttribute("aria-pressed", "true");
  await act(() =>
    appAtomRegistry.set(antigravityFirstSettings, {
      ...appAtomRegistry.get(antigravityFirstSettings)!,
      favorites: [{ provider: pi, model: otherPiModel.slug }],
    }),
  );
  await expect.element(firstOption).toHaveAccessibleName(otherPiModel.name);
  await screen.rerender(
    picker(antigravityFirst, { instanceId: antigravity, model: antigravityModel.slug }),
  );
  await expect.element(page.getByRole("option", { name: antigravityRoute })).toBeVisible();
  await screen.rerender(picker(antigravityFirst));
  await onlyFavorites.click();
  await expect.element(page.getByRole("option", { name: antigravityRoute })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await page.getByRole("button", { name: codexModel.name }).click();
  await expect.element(onlyFavorites).toHaveAttribute("aria-pressed", "false");
});

it("toggles the highlighted model with Shift+Enter", async () => {
  const onToggleModel = vi.fn();
  await using _screen = await render(<Picker onToggleModel={onToggleModel} />);
  await page.getByRole("button", { name: "Fallback model: Original model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  expect(onToggleModel).toHaveBeenCalledExactlyOnceWith(instanceId, "target");
  await expect.element(search).toBeVisible();
});

it("locks background scroll on the owning pop-out window instead of the main window", async () => {
  const popout = window.open("about:blank", "", "popup,width=640,height=480");
  if (popout === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popout.close() };

  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popout}>
        <PortalContainerContext value={popout.document.body}>
          <Picker />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popout.document.body,
    ),
  );

  const trigger = popout.document.querySelector<HTMLButtonElement>(
    'button[aria-label="Fallback model: Original model"]',
  );
  if (trigger === null) throw new Error("expected model picker trigger in pop-out");
  await act(() => trigger.click());
  const pickerContent = await vi.waitFor(() => {
    const node = popout.document.querySelector<HTMLElement>("[data-model-picker-content]");
    expect(node).not.toBeNull();
    return node!;
  });

  const PopoutWheelEvent = (popout as typeof window).WheelEvent;
  const wheel = (target: EventTarget, Wheel: typeof WheelEvent = PopoutWheelEvent) => {
    const event = new Wheel("wheel", { bubbles: true, cancelable: true, deltaY: 120 });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  expect(wheel(popout.document.body)).toBe(true);
  expect(popout.document.body.style.overflow).toBe("hidden");
  expect(wheel(pickerContent)).toBe(false);
  expect(wheel(document.body, WheelEvent)).toBe(false);
  expect(document.body.style.overflow).not.toBe("hidden");

  await act(() => trigger.click());
  await vi.waitFor(() =>
    expect(popout.document.querySelector("[data-model-picker-content]")).toBeNull(),
  );
  expect(wheel(popout.document.body)).toBe(false);
  expect(popout.document.body.style.overflow).toBe("");
});
