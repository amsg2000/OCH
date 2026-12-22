import { createEffect, createMemo, untrack } from "solid-js"
import { Schema } from "effect"
import { Persistence } from "@/runtime/persistence/schema"
import { Persist, persisted } from "@/runtime/persistence/storage"
import { useSettings } from "@/settings/model"
import { EMPTY_PINS, PinsStateSchema } from "@/shell/tabs/pins"
import { useTabs } from "@/shell/tabs/tabs"
import { DEFAULT_TAB_GROUPS_STATE, TabGroupsStateSchema } from "@/shell/titlebar/tab-groups"
import { firstEnable } from "./first-enable"
import { NavigationGroupsSchema } from "./groups"
import { migratePins, migrateTabGroups } from "./migrate"
import { EMPTY_NAVIGATION_GROUPS } from "./model"

const RecentPinsSchema = Persistence.struct({ pins: Persistence.array(Schema.String) })

/**
 * The store moves of the first time New navigation is on: this window's manual tab groups, the pin folders and Recent's pins into
 * `navigation.groups` and `navigation.pins`. The folders stay; the Consolidated prototype still reads them.
 */
export function createNavigationMigration() {
  const tabs = useTabs()

  const [tabGroups, , , tabGroupsReady] = persisted(
    Persist.window("tabs.groups"),
    TabGroupsStateSchema,
    DEFAULT_TAB_GROUPS_STATE,
  )

  const [recent, , , recentReady] = persisted(Persist.global("sidebar.recent"), RecentPinsSchema, { pins: [] })

  const [pins, setPins, , pinsReady] = persisted(
    { ...Persist.global("navigation.pins"), sync: true },
    PinsStateSchema,
    EMPTY_PINS,
  )

  const [groups, setGroups, , groupsReady] = persisted(
    { ...Persist.global("navigation.groups"), sync: true },
    NavigationGroupsSchema,
    EMPTY_NAVIGATION_GROUPS,
  )

  return {
    /** Writing before a store has loaded would replace what it holds, so `run` only after all of these are ready. */
    stores: [tabs.ready, tabGroupsReady, recentReady, pinsReady, groupsReady],
    run: () => {
      const currentPins = { items: pins.items, collapsed: pins.collapsed }

      const currentGroups = { groups: groups.groups, membership: groups.membership, order: groups.order }

      const moved = migratePins(recent.pins, currentPins, migrateTabGroups(tabGroups, tabs.store, currentGroups))

      if (moved.pins !== currentPins) setPins(moved.pins)

      if (moved.groups !== currentGroups) setGroups(moved.groups)
    },
  }
}

/**
 * Someone who never switched New navigation on or off gets it as the default. Their pins and tab groups move over once;
 * the layout itself is the default one, not one seeded from the tabs they had.
 */
export function createNavigationFirstRun() {
  const settings = useSettings()

  const pending = createMemo(
    () => settings.ready() && settings.navigation.defaulted() && !settings.navigation.get().seeded,
  )

  createEffect(() => {
    if (!pending()) return

    const migration = untrack(createNavigationMigration)

    void firstEnable({
      stores: migration.stores,
      enable: () => {},
      pending,
      migrate: migration.run,
      seed: () => settings.navigation.set({ seeded: true }),
    })
  })
}
