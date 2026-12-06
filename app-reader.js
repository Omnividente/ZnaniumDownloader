(() => {
    const pageInputSelector = '.app__reader__page-input input';
    const nextPageSelector = 'button[data-testid="reader-next"]';
    const pageLabelPattern = /^Страница (\d+) из (\d+)$/;
    const pageRenderTimeout = 60_000;

    class AppReaderError extends Error {}

    function readPagePosition() {
        const input = document.querySelector(pageInputSelector);
        const label = input?.getAttribute('aria-label');
        const match = label && pageLabelPattern.exec(label);
        if (!match) return null;
        return { input, page: Number(match[1]), totalPages: Number(match[2]) };
    }

    function canUseControl(control) {
        if (!control || control.disabled) return false;
        let bounds = control.getBoundingClientRect();
        if (!bounds.width || !bounds.height) return false;
        if (bounds.top < 0 || bounds.bottom > innerHeight || bounds.left < 0 || bounds.right > innerWidth) {
            control.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
            bounds = control.getBoundingClientRect();
        }
        return control.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2));
    }

    async function openPage(page) {
        const position = readPagePosition();
        if (position?.page === page) return;

        if (position?.page === page - 1) {
            const next = document.querySelector(nextPageSelector);
            if (canUseControl(next)) {
                next.click();
                return;
            }
        } else if (canUseControl(position?.input)) {
            const { input } = position;
            input.focus({ preventScroll: true });
            // Use the native setter so the reader sees the change on the input event.
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, String(page));
            input.dispatchEvent(new Event('input', { bubbles: true }));
            await Promise.resolve();
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
            return;
        }

        throw new AppReaderError(`Не удалось открыть страницу ${page} в читалке.`);
    }

    function checkBook(path) {
        if (location.pathname !== path) {
            throw new AppReaderError('Книга в читалке сменилась. Откройте нужную книгу и повторите загрузку.');
        }
    }

    async function waitForPageImage(page, path) {
        const selector = `.app__reader__content__img[data-index="${page - 1}"] > img`;
        const deadline = performance.now() + pageRenderTimeout;
        for (;;) {
            checkBook(path);
            const position = readPagePosition();
            if (position?.page === page) {
                const image = document.querySelector(selector);
                if (image?.complete && image.naturalWidth > 0) return image;
            }
            if (performance.now() >= deadline) break;
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new AppReaderError(`Страница ${page} не загрузилась. Откройте её в читалке и повторите загрузку.`);
    }

    async function readPageSvg(source) {
        if (!source.startsWith('blob:') || new URL(source).origin !== location.origin) return null;

        const response = await fetch(source);
        if (!/^image\/svg\+xml(?:;|$)/i.test(response.headers.get('content-type'))) {
            await response.body?.cancel();
            return null;
        }

        const svg = new DOMParser().parseFromString(await response.text(), 'image/svg+xml').documentElement;
        if (svg.localName !== 'svg') throw new Error('Invalid SVG page');

        for (const element of svg.getElementsByTagName('image')) {
            const href = element.getAttributeNode('href') ?? element.getAttributeNode('xlink:href');
            if (!href?.value.startsWith('data:image/') || /^data:image\/(?:jpeg|png);base64,/i.test(href.value)) continue;

            // PDFKit accepts JPEG and PNG. Transcode only the embedded bitmap.
            const image = new Image();
            image.src = href.value;
            await image.decode();
            const canvas = document.createElement('canvas');
            canvas.width = image.naturalWidth;
            canvas.height = image.naturalHeight;
            canvas.getContext('2d').drawImage(image, 0, 0);
            href.value = canvas.toDataURL('image/png');
        }
        return svg;
    }

    async function startAppDownload(startPage, endPage, { path, title }) {
        let page = startPage;
        try {
            checkBook(path);
            const position = readPagePosition();
            if (!position || startPage < 1 || startPage > endPage || endPage > position.totalPages) {
                throw new AppReaderError('Не удалось определить диапазон. Откройте книгу и выберите страницы ещё раз.');
            }

            const bookTitle = title || `Книга ${path.split('/')[2]}`;
            const pdf = new PDFDocument({ autoFirstPage: false, margin: 0, info: { Title: bookTitle } });
            const stream = pdf.pipe(blobStream());
            let rasterContext;
            for (; page <= endPage; page++) {
                checkBook(path);
                await openPage(page);
                const image = await waitForPageImage(page, path);
                const { naturalWidth: width, naturalHeight: height } = image;
                const svg = await readPageSvg(image.currentSrc);
                pdf.addPage({ size: [width, height] });
                if (svg) {
                    SVGtoPDF(pdf, svg, 0, 0, {
                        assumePt: true,
                        imageCallback: link => link.startsWith('data:image/') ? link.replace(/\s+/g, '') : ''
                    });
                } else {
                    rasterContext ??= document.createElement('canvas').getContext('2d', { alpha: false });
                    const { canvas } = rasterContext;
                    if (canvas.width !== width || canvas.height !== height) {
                        canvas.width = width;
                        canvas.height = height;
                    }
                    rasterContext.fillStyle = '#fff';
                    rasterContext.fillRect(0, 0, width, height);
                    rasterContext.drawImage(image, 0, 0);
                    const jpeg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.95));
                    if (!jpeg) throw new AppReaderError(`Не удалось сохранить изображение страницы ${page}.`);
                    pdf.image(await jpeg.arrayBuffer(), 0, 0);
                }
                if (page < endPage) {
                    const percentage = Math.floor((page - startPage + 1) * 100 / (endPage - startPage + 1));
                    await chrome.runtime.sendMessage({ action: 'updateProgress', percentage });
                }
            }

            await new Promise((resolve, reject) => {
                stream.once('finish', resolve);
                stream.once('error', reject);
                pdf.end();
            });
            checkBook(path);
            const link = document.createElement('a');
            link.href = URL.createObjectURL(stream.toBlob('application/pdf'));
            link.download = `${bookTitle}.pdf`;
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href), 30000);
        } catch (error) {
            let text = 'Не удалось создать PDF. Повторите загрузку.';
            if (error instanceof AppReaderError) text = error.message;
            else if (error.name === 'SecurityError') text = `Читалка ограничила доступ к изображению страницы ${page}.`;
            else console.error('[ZnaniumDownloader] Ошибка сборки PDF:', error);
            await chrome.runtime.sendMessage({ action: 'stopDownload', error: text });
            return;
        }

        await chrome.runtime.sendMessage({ action: 'updateProgress', percentage: 100 });
        await chrome.runtime.sendMessage({ action: 'stopDownload' });
    }

    window.startAppDownload = startAppDownload;
    return readPagePosition()?.totalPages ?? null;
})();
