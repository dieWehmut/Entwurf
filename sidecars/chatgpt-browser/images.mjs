export const IMAGES_URL = 'https://chatgpt.com/images';

export function isImagesUrl(url) {
  return url === IMAGES_URL || url === IMAGES_URL + '/';
}

// Only an Images submission can transition to a newly created conversation.
export function isResultUrl(url) {
  return /^https:\/\/chatgpt\.com\/c\/[A-Za-z0-9_-]+\/?$/.test(url);
}
