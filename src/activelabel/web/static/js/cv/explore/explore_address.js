// @ts-check
/* What the Explore step keeps in the address, so a reload (F5), Back and Forward, or a link reopen the map with the
 * same cluster picked: the scope of the map as `cluster=3` (numbered from 1, as the screen names it: "Cluster 3"),
 * `cluster=none` (the images without a cluster) or `group=<id>` (a group drawn on the map). Every image is the
 * absence of both. What is not ours (`lang`, the gallery's own parameters) is kept as it is; a value the step does not
 * know is ignored. */
import { ALL, NONE, drawnScope, scopeCluster, scopeDrawn, clusterScope } from '../map/cluster_scope.js';

/** The parameters of the step. */
const KEYS = ['cluster', 'group'];

/**
 * The query string with the scope of the map set (and the old one taken out).
 * @param {string} search The query string now (`location.search`).
 * @param {string} scope The scope (`all`, `none`, `cluster:N` or `group:id`).
 * @returns {string} The query string: empty, or starting with `?`.
 */
export function withExploreScope(search, scope) {
  const params = new URLSearchParams(search);
  KEYS.forEach((key) => params.delete(key));
  const cluster = scopeCluster(scope);
  const drawn = scopeDrawn(scope);
  if (cluster != null) params.set('cluster', String(cluster + 1));
  else if (scope === NONE) params.set('cluster', 'none');
  else if (drawn) params.set('group', drawn);
  const text = params.toString();
  return text ? `?${text}` : '';
}

/**
 * The query string without the step's parameters: the other steps do not carry the scope of the map.
 * @param {string} search The query string now (`location.search`).
 * @returns {string} The query string: empty, or starting with `?`.
 */
export function withoutExplore(search) {
  return withExploreScope(search, ALL);
}

/**
 * The scope of the map an address asks for.
 * @param {string} search The query string (`location.search`).
 * @returns {string} The scope; every image when the address says nothing (or something unknown).
 */
export function exploreScopeFromSearch(search) {
  const params = new URLSearchParams(search);
  const cluster = params.get('cluster');
  if (cluster === 'none') return NONE;
  if (cluster && /^[1-9]\d*$/.test(cluster)) return clusterScope(Number(cluster) - 1);
  const group = params.get('group');
  return group ? drawnScope(group) : ALL;
}

/**
 * Writes the scope of the map into the address (the history entry is replaced, so picking clusters does not pile up
 * pages to go Back through).
 * @param {string} scope The scope.
 */
export function exploreScopeToUrl(scope) {
  const search = withExploreScope(window.location.search, scope);
  if (search === window.location.search) return;
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${search}${window.location.hash}`);
}
