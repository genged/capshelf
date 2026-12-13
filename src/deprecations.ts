/**
 * Warnings for the ways to bind a data repo that the capshelf-owned clone
 * replaces. Each still works for one release and prints its replacement.
 */
import { PRODUCT_NAME } from "./identity";

export const NO_UPSTREAM_DEPRECATION = `⚠ --no-upstream is deprecated: a data repo is always a URL. For a repo on this machine, run: ${PRODUCT_NAME} init --new local`;

export const BIND_DEPRECATION = `⚠ binding a data repo path is deprecated: capshelf clones the upstream in the project manifest itself. Remove .capshelf/local.json to use that clone`;

export const SYNC_DEPRECATION = `⚠ data sync is deprecated: ${PRODUCT_NAME} update fetches the data repo first`;

export const HOME_ENV_DEPRECATION = `⚠ $CAPSHELF_HOME is deprecated: capshelf clones the upstream in the project manifest itself`;
