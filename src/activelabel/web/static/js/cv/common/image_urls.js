// @ts-check
/* The addresses of an image of a project: its file and its thumbnail. */

/**
 * The address of the image file.
 * @param {number|string} projectId The project.
 * @param {number|string} imageId The image.
 * @returns {string} The path of the file.
 */
export const imageFileUrl = (projectId, imageId) => `/api/projects/${projectId}/images/${encodeURIComponent(imageId)}/file`;

/**
 * The address of the image thumbnail.
 * @param {number|string} projectId The project.
 * @param {number|string} imageId The image.
 * @returns {string} The path of the thumbnail.
 */
export const imageThumbUrl = (projectId, imageId) => `/api/projects/${projectId}/images/${encodeURIComponent(imageId)}/thumb`;
