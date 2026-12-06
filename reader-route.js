function getZnaniumReaderType(url) {
    try {
        const { protocol, hostname, pathname, searchParams } = new URL(url);
        if (hostname === 'znanium.ru' && pathname === '/read' && searchParams.has('id')) {
            return 'web';
        }
        if (protocol === 'https:' && hostname === 'app.znanium.ru' && /^\/reader\/\d+\/?$/.test(pathname)) {
            return 'app';
        }
    } catch {
        return null;
    }
    return null;
}
