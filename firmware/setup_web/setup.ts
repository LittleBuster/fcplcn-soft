/**
 * @file setup.ts
 * @brief Preview the board selected during first boot.
 */
import { installSelectMenus } from '../web/modules/select.ts';

const model = document.querySelector<HTMLSelectElement>('#board-model')!;
const placeholder = document.getElementById('board-preview-placeholder')!;
const image = document.querySelector<HTMLImageElement>('#board-preview-image')!;

/** @brief Switch between the selected board image and its placeholder. */
function showImage(loaded: boolean) {
  image.hidden = !loaded;
  placeholder.toggleAttribute('hidden', loaded);
}

/** @brief Update the board illustration when the selection changes. */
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
installSelectMenus();
updatePreview();
