import { defined } from "@cesium/core";
import CallbackPositionProperty from "./CallbackPositionProperty.js";
import CallbackProperty from "./CallbackProperty.js";
import Property from "./Property.js";
import ReferenceProperty from "./ReferenceProperty.js";

/**
 * Returns true when a property can vary across frames or change without firing
 * the entity's own definitionChanged chain (e.g. ReferenceProperty target swap
 * or removal).
 *
 * @param {Property|undefined} property
 * @returns {boolean}
 * @private
 */
export function isVisualizerPropertyDynamic(property) {
  return (
    defined(property) &&
    (!Property.isConstant(property) ||
      property instanceof ReferenceProperty ||
      property instanceof CallbackProperty ||
      property instanceof CallbackPositionProperty)
  );
}

/**
 * Classifies an entity + graphics bag as dynamic (must update every frame)
 * vs purely constant (updates only on initial add and collection change events).
 *
 * @param {Entity} entity
 * @param {object} graphics
 * @param {string[]} propertyNames
 * @returns {boolean}
 * @private
 */
export function isVisualizerEntityDynamic(entity, graphics, propertyNames) {
  if (defined(entity.availability) || defined(entity.parent)) {
    return true;
  }
  if (isVisualizerPropertyDynamic(entity._position)) {
    return true;
  }
  for (let i = 0; i < propertyNames.length; i++) {
    if (isVisualizerPropertyDynamic(graphics[propertyNames[i]])) {
      return true;
    }
  }
  return false;
}

/**
 * Applies collectionChanged deltas to paired `_items`, `_dynamicItems`,
 * `_constantItems`, and `_dirtyConstantItems` partitions.
 *
 * @private
 */
export function partitionVisualizerCollectionChanged(
  visualizer,
  graphicsKey,
  propertyNames,
  createData,
  returnPrimitive,
  added,
  removed,
  changed,
) {
  const items = visualizer._items;
  const dynamicItems = visualizer._dynamicItems;
  const constantItems = visualizer._constantItems;
  const dirtyConstantItems = visualizer._dirtyConstantItems;
  const cluster = visualizer._cluster;

  for (let i = added.length - 1; i > -1; i--) {
    const entity = added[i];
    const graphics = entity[graphicsKey];
    if (defined(graphics) && defined(entity._position)) {
      const item = createData(entity);
      items.set(entity.id, item);
      if (isVisualizerEntityDynamic(entity, graphics, propertyNames)) {
        dynamicItems.set(entity.id, item);
      } else {
        constantItems.set(entity.id, item);
        dirtyConstantItems.set(entity.id, item);
      }
    }
  }

  for (let i = changed.length - 1; i > -1; i--) {
    const entity = changed[i];
    const graphics = entity[graphicsKey];
    if (defined(graphics) && defined(entity._position)) {
      let item = items.get(entity.id);
      if (!defined(item)) {
        item = createData(entity);
        items.set(entity.id, item);
      }
      dynamicItems.remove(entity.id);
      constantItems.remove(entity.id);
      dirtyConstantItems.remove(entity.id);
      if (isVisualizerEntityDynamic(entity, graphics, propertyNames)) {
        dynamicItems.set(entity.id, item);
      } else {
        constantItems.set(entity.id, item);
        dirtyConstantItems.set(entity.id, item);
      }
    } else {
      returnPrimitive(items.get(entity.id), entity, cluster);
      items.remove(entity.id);
      dynamicItems.remove(entity.id);
      constantItems.remove(entity.id);
      dirtyConstantItems.remove(entity.id);
    }
  }

  for (let i = removed.length - 1; i > -1; i--) {
    const entity = removed[i];
    returnPrimitive(items.get(entity.id), entity, cluster);
    items.remove(entity.id);
    dynamicItems.remove(entity.id);
    constantItems.remove(entity.id);
    dirtyConstantItems.remove(entity.id);
  }
}

const EntityVisualizerPartition = {
  isVisualizerPropertyDynamic,
  isVisualizerEntityDynamic,
  partitionVisualizerCollectionChanged,
};

export default EntityVisualizerPartition;
