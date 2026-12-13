/**
 * The scene-shaped data the kit ships: prefab fragments a scene copies,
 * which the editor's component library and `list_components` offer.
 */

import type { PrefabConfig } from 'm2d-engine/schema';

export type { PrefabTemplate } from 'm2d-engine';

/** A prefab as a scene declares it. */
export type ScenePrefab = PrefabConfig;
