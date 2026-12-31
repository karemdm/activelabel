// @ts-check
/* The models of the catalog by family, architecture (or generation) and size or variant (#632): the lists of a family,
 * the model it proposes first, and the names and facts of a model the screens show. The cards of the new run that
 * choose among them are in `cv/training/new_run_picker.js`. */
import { num, nf1, t, tr } from '../../shell/i18n.js';

/**
 * The architectures of a family, in catalog order. `models` are the catalog's; returns their names.
 * @param {Record<string, any>[]} models The catalogue's models.
 * @param {string} family The family.
 * @returns {string[]} The names of the architectures.
 */
export const archsOf = (models, family) => [...new Set(models.filter((m) => m.family === family).map((m) => m.arch || m.label))];

/**
 * The models of one architecture of a family, in catalog order (smallest first in the catalog).
 * @param {Record<string, any>[]} models The catalogue's models.
 * @param {string} family The family.
 * @param {string} arch The architecture.
 * @returns {Record<string, any>[]} The models.
 */
export const variantsOf = (models, family, arch) => models.filter((m) => m.family === family && (m.arch || m.label) === arch);

/**
 * The name of a model inside its architecture: its variant, or nothing when the architecture has only it.
 * @param {Record<string, any>} m The catalog model.
 * @returns {string} The variant, or ''.
 */
const variantName = (m) => m.variant || '';

/**
 * The model a family proposes first: its default architecture (`defaultArch`, from the catalog) or its first
 * one, in the size this computer suits (`size`, from /training/environment) when the architecture has it,
 * else its first variant. Returns the model, or null when the family has none.
 * @param {Record<string, any>[]} models The catalogue's models.
 * @param {string} family The family.
 * @param {Record<string, string>} [defaultArch] The default architecture of each family.
 * @param {string|number|null} [size] The size this computer suits.
 * @returns {Record<string, any>|null} The model, or null.
 */
export function defaultModel(models, family, defaultArch = {}, size = null) {
  const archs = archsOf(models, family);
  if (!archs.length) return null;
  const arch = archs.includes(defaultArch[family]) ? defaultArch[family] : archs[0];
  const list = variantsOf(models, family, arch);
  return list.find((m) => size && m.variant === size) || list[0];
}

/**
 * "25.9 M parameters Â· ~99 MB" (in the interface language), or '' when the catalog does not know the size.
 * @param {Record<string, any>} m The catalog model (`params_m`, `file_mb`).
 * @returns {string} The facts.
 */
export function sizeFacts(m) {
  if (m.params_m == null) return '';
  return t('tr.size_facts', { params: nf1.format(m.params_m), mb: num(Math.round(m.file_mb)) });
}

/**
 * The name of a catalog model on every screen, in one style whatever its family (#668): its architecture and
 * its variant with a space ("ResNet 18", "EfficientNet B5", "YOLO26 m"); the catalog label only when the model
 * has no architecture. torchvision and timm name the same networks differently ("ResNet-18", "ResNet 18").
 * @param {Record<string, any>} m The catalog model.
 * @returns {string} The name.
 */
export const modelName = (m) => (m.arch ? [m.arch, m.variant].filter(Boolean).join(' ') : m.label || m.id);

/** The name of a catalog model with its family, where runs and models of several families sit together: the
 *  family tells apart names alike, torchvision's and timm's ResNet 18 (#1766).
 *  @param {{arch?: string, variant?: string, label?: string, id: string, family?: string}} m The catalog model.
 *  @returns {string} "ResNet 18 (timm)"; the name alone for a model without a family. */
export const modelFullName = (m) => (m.family ? `${modelName(m)} (${tr(`tr.family.${m.family}`, m.family)})` : modelName(m));

/** Parameters (in millions) from which a model is "very large" for a computer without a GPU (#668): ViT-L, the
 *  largest RegNets and EfficientNets. */
const LARGE_ON_CPU_M = 100;

/**
 * Whether `m` is very large for training on the CPU.
 * @param {Record<string, any>} m The catalog model (`params_m`).
 * @returns {boolean} Whether it is.
 */
export const largeForCpu = (m) => m.params_m != null && m.params_m >= LARGE_ON_CPU_M;

/**
 * One line that names the chosen model: "Ultralytics YOLO26 m Â· Instance".
 * @param {Record<string, any>} m The catalog model.
 * @returns {string} The line.
 */
export function modelSummary(m) {
  const name = [tr(`tr.family.${m.family}`, m.family), m.arch || m.label, variantName(m)].filter(Boolean).join(' ');
  return `${name} · ${tr(`tr.kind.${m.task_kind}`, m.task_kind)}`;
}
