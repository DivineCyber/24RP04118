document.addEventListener('DOMContentLoaded', () => {
    const searchInput = document.getElementById('search');
    const resultsContainer = document.getElementById('project-results');
    if (!searchInput || !resultsContainer) return;

    const endpoint = searchInput.dataset.endpoint || '/projects/search';
    let timer;
    let controller;

    async function loadResults(keyword, page = 1) {
        controller?.abort();
        controller = new AbortController();
        resultsContainer.style.opacity = '0.5';
        const params = new URLSearchParams({ q: keyword, page });

        try {
            const response = await fetch(`${endpoint}?${params}`, { signal: controller.signal });
            if (!response.ok) throw new Error('Unable to load search results.');
            resultsContainer.innerHTML = await response.text();
            resultsContainer.style.opacity = '1';
        } catch (error) {
            if (error.name === 'AbortError') return;
            resultsContainer.style.opacity = '1';
            resultsContainer.innerHTML = '<div class="alert alert-error">Search failed. Please try again.</div>';
            console.error(error);
        }
    }

    searchInput.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(() => loadResults(searchInput.value.trim()), 350);
    });

    resultsContainer.addEventListener('click', (event) => {
        const link = event.target.closest('.page-link');
        if (!link) return;
        event.preventDefault();
        const url = new URL(link.href);
        loadResults(searchInput.value.trim(), url.searchParams.get('page') || 1);
    });
});
