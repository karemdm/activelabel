import test from 'node:test';
import assert from 'node:assert/strict';

const { imageFileUrl, imageThumbUrl } = await import('../../../../src/activelabel/web/static/js/cv/common/image_urls.js');

test('the file and thumbnail addresses name the project and the image', () => {
  assert.equal(imageFileUrl(3, 'a.png'), '/api/projects/3/images/a.png/file');
  assert.equal(imageThumbUrl(3, 'a.png'), '/api/projects/3/images/a.png/thumb');
});

test('an image id with a slash, a space or a hash is encoded, so it stays one path segment', () => {
  assert.equal(imageFileUrl(1, 'a b/c#d'), '/api/projects/1/images/a%20b%2Fc%23d/file');
  assert.equal(imageThumbUrl(1, 'a b/c#d'), '/api/projects/1/images/a%20b%2Fc%23d/thumb');
});
