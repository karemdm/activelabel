// @ts-check
/* Reading the similarity map for the gallery (#4380): the Cluster and group filters follow what the map says, but a
 * read that fails for a moment (network, a busy server) must not take the filter the person chose away. */
import { api } from '../../shell/api.js';
import { toastError } from '../../shell/toast.js';
import { ALL, scopeInfo } from '../map/cluster_scope.js';
import { loadDrawn } from '../map/map_groups.js';

/** The map is read this many times while a cluster or group filter is on. */
export const MAP_TRIES = 3;
/** Milliseconds between two tries. */
export const MAP_RETRY_MS = 3000;

/**
 * Reads the clusters and the drawn groups and gives them to the filters. A failed read leaves the filters as they are:
 * when a cluster or group filter is on, the error is said once and the read is tried again a few times.
 * @param {{projectId: number, side: {setMap: (info: *) => void, state: () => {scope?: string}}, delay?: number}} o The
 *   project, the side filters and the wait between tries.
 * @returns {Promise<number>} The images on the map (0 without a map or when it could not be read).
 */
export async function readMap(o) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const [state, drawn] = await Promise.all([api('GET', `/projects/${o.projectId}/curation/similarity?points=0`), loadDrawn(o.projectId, true)]);
      o.side.setMap({ ...scopeInfo(state), drawn: drawn.groups });
      return scopeInfo(state).total;
    } catch (err) {
      const scope = o.side.state().scope;
      if (!scope || scope === ALL) { o.side.setMap(null); return 0; }   // nothing chosen on the map to lose: the gallery works without the group
      if (attempt === 1) toastError(err);
      if (attempt >= MAP_TRIES) return 0;   // the filter stays; the next time the step is shown reads the map again
      await new Promise((resolve) => setTimeout(resolve, o.delay ?? MAP_RETRY_MS));
    }
  }
}
