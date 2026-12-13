// Asset quality variants: the naming a build script writes files under
// and the engine loads them by. No DOM and no engine at load, so a Vite
// config can import it.
export { QUALITY_AXES, qualityVariants, variantFolder, variantUrl, qualityIssues, Quality } from './core/quality.ts';
export type { QualityAsset, QualityAxis, QualityAxisSpec, QualityDeclaration } from './core/quality.ts';
