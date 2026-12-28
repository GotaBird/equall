// Attributes the extraction leaves in the markup for the axe scanner, which removes them before
// axe runs (see html-extract.ts).
export const DYNAMIC_MARKER_PREFIX = 'data-eq-dyn-' // a neutralized dynamic attribute, by its name
export const COMPONENT_MARKER = 'data-eq-pc' // an element that static markup cannot fully show
