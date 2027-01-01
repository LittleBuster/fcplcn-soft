/**
 * @file product-head.ts
 * @brief Заголовки для Vite. В исходном HTML остаётся читаемый текст для предпросмотра ссылок.
 */
import product from '../../config/product.json' with { type: 'json' };

/** @brief Экранирует название продукта перед подстановкой в HTML. */
function escapeHtml(text: string) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** @brief Подставляет данные продукта в заголовок сборки хаба или облака. */
export function productHead(panel: 'hub' | 'cloud') {
  const name = escapeHtml(product.name);
  const fullName = escapeHtml(product.fullName);
  const title = panel === 'hub' ? `${name} · Хаб — ${fullName}` : `${name} · Облако`;
  const description =
    panel === 'hub'
      ? `Локальная панель умного дома ${name}`
      : `${fullName} — управление вашим умным домом.`;

  return {
    name: 'fcplcn-product-title',
    /** @brief Обновляет метаданные страницы по выбранному варианту панели. */
    transformIndexHtml(html: string) {
      return html
        .replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`)
        .replace(
          /(<meta\s+name="(description|apple-mobile-web-app-title)"\s+content=")[^"]*"/g,
          (_, prefix, key) => prefix + (key === 'description' ? description : name) + '"',
        );
    },
  };
}
