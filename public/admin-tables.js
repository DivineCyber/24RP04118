document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('[data-admin-directory]').forEach(directory => {
        const rows = [...directory.querySelectorAll('[data-directory-row]')];
        const search = directory.querySelector('[data-table-search]');
        const filter = directory.querySelector('[data-table-filter]');
        const count = directory.querySelector('[data-table-count]');
        const pagination = directory.querySelector('[data-table-pagination]');
        const pageSize = 8;
        let currentPage = 1;
        let visibleRows = rows;

        const render = () => {
            const term = (search?.value || '').trim().toLocaleLowerCase();
            const status = (filter?.value || '').trim().toLocaleLowerCase();
            visibleRows = rows.filter(row => {
                const matchesSearch = !term || row.textContent.toLocaleLowerCase().includes(term);
                const statuses = (row.dataset.status || '').toLocaleLowerCase().split(',');
                const matchesStatus = !status || statuses.includes(status);
                return matchesSearch && matchesStatus;
            });
            const pageCount = Math.max(1, Math.ceil(visibleRows.length / pageSize));
            currentPage = Math.min(currentPage, pageCount);
            rows.forEach(row => { row.hidden = true; });
            visibleRows.slice((currentPage - 1) * pageSize, currentPage * pageSize).forEach(row => { row.hidden = false; });
            if (count) count.textContent = `${visibleRows.length} ${directory.closest('.admin-main')?.querySelector('h1')?.textContent.toLowerCase().includes('proposal') ? 'proposals' : 'accounts'}`;
            if (!pagination) return;
            pagination.replaceChildren();
            if (visibleRows.length <= pageSize) return;
            const makeButton = (label, page, disabled = false, active = false) => {
                const button = document.createElement('button');
                button.type = 'button';
                button.textContent = label;
                button.disabled = disabled;
                button.className = active ? 'active' : '';
                button.addEventListener('click', () => { currentPage = page; render(); });
                pagination.append(button);
            };
            makeButton('Previous', Math.max(1, currentPage - 1), currentPage === 1);
            for (let page = 1; page <= pageCount; page += 1) makeButton(String(page), page, false, page === currentPage);
            makeButton('Next', Math.min(pageCount, currentPage + 1), currentPage === pageCount);
        };
        search?.addEventListener('input', () => { currentPage = 1; render(); });
        filter?.addEventListener('change', () => { currentPage = 1; render(); });
        render();
    });
});
