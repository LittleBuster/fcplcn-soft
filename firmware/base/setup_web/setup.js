'use strict';

const model = document.getElementById('board-model');
const placeholder = document.getElementById('board-preview-placeholder');
const image = document.getElementById('board-preview-image');

function showImage(loaded) {
  image.hidden = !loaded;
  placeholder.toggleAttribute('hidden', loaded);
}

function updatePreview() {
  const option = model.selectedOptions[0];
  const source = option?.dataset.image;
  if (!source) {
    image.removeAttribute('src');
    image.alt = '';
    showImage(false);
    return;
  }
  if (image.getAttribute('src') !== source) {
    showImage(false);
    image.alt = option.textContent.trim();
    image.src = source;
  }
}

image.addEventListener('load', () => showImage(image.naturalWidth > 0));
image.addEventListener('error', () => showImage(false));
model.addEventListener('change', updatePreview);
window.addEventListener('pageshow', updatePreview);
updatePreview();
