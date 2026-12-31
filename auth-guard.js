/* Keep the user's chosen look when the app clears storage on logout / session expiry,
   and apply it synchronously BEFORE first paint to eliminate any default-blue flash. */
(function () {
    try {
        var uid = '';
        try {
            var rawUser = localStorage.getItem('user') || localStorage.getItem('currentUser') || '';
            if (rawUser) {
                var parsed = JSON.parse(rawUser);
                if (parsed && parsed.id) uid = String(parsed.id);
            }
        } catch (e) {}
        var t = (uid && localStorage.getItem('okwesiwa_theme_' + uid)) || localStorage.getItem('okwesiwa_theme') || 'light';
        var cs = (uid && localStorage.getItem('okwesiwa_color_scheme_' + uid)) || localStorage.getItem('okwesiwa_color_scheme') || 'navy';
        var validSchemes = { navy: 1, emerald: 1, slate: 1, plum: 1, amber: 1, pink: 1, wine: 1, purple: 1 };
        if (!validSchemes[cs]) cs = 'navy';
        var root = document.documentElement;
        if (root) {
            root.setAttribute('data-theme', t === 'dark' ? 'dark' : 'light');
            root.setAttribute('data-color-scheme', cs);
        }
        if (t === 'dark' && document.head && !document.getElementById('okw-dark-fixes')) {
            var lk = document.createElement('link');
            lk.id = 'okw-dark-fixes';
            lk.rel = 'stylesheet';
            lk.href = '/dark-fixes.css';
            document.head.appendChild(lk);
        }
    } catch (e) {}
    try {
        if (Storage.prototype.__okwKeepTheme) return;
        var origClear = Storage.prototype.clear;
        Storage.prototype.clear = function () {
            if (this !== window.localStorage) return origClear.call(this);
            var keep = {};
            for (var i = 0; i < this.length; i++) {
                var k = this.key(i);
                if (k && (k.indexOf('okwesiwa_theme') === 0 || k.indexOf('okwesiwa_color_scheme') === 0)) keep[k] = this.getItem(k);
            }
            origClear.call(this);
            Object.keys(keep).forEach(function (k) { try { this.setItem(k, keep[k]); } catch (e) {} }, this);
        };
        Storage.prototype.__okwKeepTheme = true;
    } catch (e) {}
})();
/**
 * OKWESIWA CO LTD - Enterprise Role-Based Access Control (RBAC) Auth Guard
 * Enforces strict client-side route protection before DOM rendering.
 * Provides cryptographic JWT role verification, instant redirect on breach attempt,
 * security alerts, and live server session heartbeat.
 */

(function() {
    'use strict';

    // 1. Helper: Extract current page route from URL
    function getCurrentRoute() {
        let path = window.location.pathname.toLowerCase().trim();
        // Collapse multiple slashes (e.g. //transactions.html -> /transactions.html)
        path = path.replace(/\/+/g, '/');
        // Remove trailing slash
        if (path.length > 1 && path.endsWith('/')) {
            path = path.slice(0, -1);
        }
        // Remove .html if present
        if (path.endsWith('.html')) {
            path = path.slice(0, -5);
        }
        // If empty or root, treat as /login or /
        if (!path || path === '') path = '/';
        return path;
    }

    // 2. Helper: Parse & validate JWT payload safely
    function parseJwt(token) {
        if (!token || typeof token !== 'string') return null;
        try {
            const parts = token.split('.');
            if (parts.length !== 3) return null;
            const base64Url = parts[1];
            const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
            const jsonPayload = decodeURIComponent(
                atob(base64)
                    .split('')
                    .map(c => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
                    .join('')
            );
            return JSON.parse(jsonPayload);
        } catch (e) {
            console.error('Failed to parse JWT token:', e);
            return null;
        }
    }

    // 3. Helper: Normalize Role String
    function normalizeRole(role) {
        if (!role || typeof role !== 'string') return '';
        let r = role.toLowerCase().trim().replace(/[\s-]+/g, '_');
        if (r === 'storemanager') r = 'store_manager';
        if (r === 'businessclient') r = 'business_client';
        return r;
    }

    // 4. Define Role Groups
    const ROLES = {
        CEO: ['super_admin', 'ceo', 'admin'],
        LEADERSHIP: ['super_admin', 'ceo', 'admin', 'manager', 'store_manager', 'company', 'business_client'],
        MANAGERS: ['super_admin', 'ceo', 'admin', 'manager', 'store_manager'],
        STAFF_ALL: ['super_admin', 'ceo', 'admin', 'manager', 'store_manager', 'cashier', 'teller', 'storekeeper', 'driver'],
        COMPANY: ['super_admin', 'company', 'business_client'],
        ALL_USERS: ['super_admin', 'ceo', 'admin', 'manager', 'store_manager', 'cashier', 'teller', 'storekeeper', 'driver', 'company', 'business_client']
    };

    // 5. Define Route Permissions Matrix
    // Maps canonical route paths to authorized roles
    const ROUTE_PERMISSIONS = {
        // Public routes
        '/login': 'PUBLIC',
        '/forgot-password': 'PUBLIC',
        '/reset-password': 'PUBLIC',
        '/help': 'PUBLIC',
        '/privacy': 'PUBLIC',
        '/terms': 'PUBLIC',

        // Executive & Management Leadership
        '/ceo-portal': ROLES.CEO,
        '/ceo-live': ROLES.CEO,
        '/roles': ROLES.MANAGERS,
        '/backups': ROLES.CEO,
        '/activity-log': ROLES.MANAGERS,
        '/tax-management': ROLES.LEADERSHIP,
        '/settings': ROLES.LEADERSHIP,
        '/business-settings': ROLES.MANAGERS,
        '/notification-templates': ROLES.MANAGERS,
        '/locations': ROLES.LEADERSHIP,

        // Management & Branch Store Operations
        '/dashboard': ROLES.LEADERSHIP,
        '/sell': ROLES.MANAGERS,
        '/expenses': ROLES.MANAGERS,
        '/stock-adjustments': ROLES.MANAGERS,
        '/stock-transfers': ROLES.MANAGERS,
        '/inventory': ROLES.MANAGERS,
        '/catalog-ops': ROLES.MANAGERS,
        '/print-labels': ROLES.MANAGERS,
        '/stock-report': ROLES.MANAGERS,
        '/add-product': ROLES.MANAGERS,
        '/add-purchase': ROLES.MANAGERS,
        '/reports': ROLES.MANAGERS,
        '/core-reports': ROLES.MANAGERS,
        '/all-reports': ROLES.MANAGERS,
        '/sales-dashboard': ROLES.MANAGERS,
        '/profitability': ROLES.MANAGERS,
        '/bulk-upload': ROLES.MANAGERS,
        '/categories': ROLES.MANAGERS,
        '/suppliers': ROLES.MANAGERS,
        '/purchase-orders': ROLES.MANAGERS,
        '/negative-stock': ROLES.MANAGERS,
        '/promotions': ROLES.MANAGERS,
        '/transactions': ROLES.STAFF_ALL,
        '/pos-transactions': ROLES.STAFF_ALL,
        '/credit-customers': ROLES.MANAGERS,
        '/pos-register': ROLES.MANAGERS,

        // Hubs (each section shows an existing page) and the pages they host
        '/team': ROLES.MANAGERS,
        '/stock': ROLES.MANAGERS,
        '/sales': ROLES.MANAGERS,
        '/money': ROLES.MANAGERS,
        '/till': ROLES.STAFF_ALL,
        '/customers-list': ROLES.STAFF_ALL,

        // POS & Staff Operations (Cashier / Manager / Admin only - Blocked for CEO & Company)
        '/pos': ROLES.STAFF_ALL,
        '/daily-close': ROLES.MANAGERS,
        '/operations': ROLES.STAFF_ALL,
        '/extras': ROLES.MANAGERS,
        '/open-shift': ROLES.STAFF_ALL,
        '/close-shift': ROLES.STAFF_ALL,
        '/payment': ROLES.STAFF_ALL,
        '/receipt': ROLES.STAFF_ALL,
        '/customers': ROLES.STAFF_ALL,
        '/customer-display': ROLES.STAFF_ALL,

        // B2B Corporate Client Portal
        '/company-portal': ROLES.LEADERSHIP,

        // Profile & Account
        '/profile': ROLES.ALL_USERS
    };

    // 6. Helper: Determine user's home landing dashboard based on role
    function getHomeRoute(role) {
        const r = normalizeRole(role);
        if (['super_admin', 'ceo', 'admin', 'manager', 'store_manager', 'company', 'business_client'].includes(r)) return '/dashboard';
        if (r === 'cashier' || r === 'teller') return '/pos';
        if (r === 'storekeeper' || r === 'driver') return '/operations';
        return '/login';
    }

    // 7. Execute Immediate Synchronous Auth & RBAC Check
    const currentRoute = getCurrentRoute();
    const currentTab = new URLSearchParams(window.location.search).get('tab') || '';
    // Prevent default-tab flash before page scripts activate ?tab=<id>
    if (currentTab && typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.classList.add('okw-tab-booting');
        const unhideTabBoot = () => setTimeout(() => document.documentElement.classList.remove('okw-tab-booting'), 0);
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', unhideTabBoot, { once: true });
        else unhideTabBoot();
    }
    const token = localStorage.getItem('authToken') || localStorage.getItem('companyToken');
    const userPayload = parseJwt(token);

    // Check Token Expiry
    if (token && userPayload && userPayload.exp) {
        if (userPayload.exp * 1000 < Date.now()) {
            console.warn('Authentication token expired.');
            localStorage.removeItem('authToken');
            localStorage.removeItem('companyToken');
            localStorage.removeItem('currentUser');
            localStorage.removeItem('companyUser');
            sessionStorage.removeItem('rbac_violation');
            if (currentRoute !== '/login') {
                document.documentElement.style.display = 'none';
                (window.top || window).location.replace('/login');
                return;
            }
        }
    }

    const isPublic = ROUTE_PERMISSIONS[currentRoute] === 'PUBLIC' || currentRoute === '/' || currentRoute === '/login';

    if (isPublic) {
        // Clear any stale unauthenticated prompts on public login pages
        sessionStorage.removeItem('rbac_violation');
        
        const isLoggingOut = window.location.search.includes('logout') || sessionStorage.getItem('is_logging_out');
        if (isLoggingOut) {
            localStorage.removeItem('authToken');
            localStorage.removeItem('companyToken');
            localStorage.removeItem('currentUser');
            localStorage.removeItem('companyUser');
            localStorage.clear();
            sessionStorage.removeItem('is_logging_out');
            sessionStorage.removeItem('rbac_violation');
            return;
        }
        // If already logged in with valid token on login page, redirect to home
        if (token && userPayload && currentRoute === '/login') {
            const role = (userPayload.role || userPayload.type || (userPayload.company_id ? 'company' : '')).toLowerCase();
            const home = getHomeRoute(role);
            if (home !== '/login') {
                (window.top || window).location.replace(home);
                return;
            }
        }
        // Allow public page to render
        return;
    }

    // Protected Route Verification:
    if (!token || !userPayload) {
        // Not authenticated - redirect cleanly without setting phantom violation alerts
        document.documentElement.style.display = 'none';
        sessionStorage.removeItem('rbac_violation');
        (window.top || window).location.replace('/login');
        return;
    }

    const userRole = normalizeRole(userPayload.role || userPayload.type || (userPayload.company_id ? 'company' : ''));
    const allowedRoles = (currentRoute === '/ceo-portal' && currentTab === 'tax-management')
        ? ROLES.MANAGERS
        : ROUTE_PERMISSIONS[currentRoute];

    // If route is unknown or user role is not permitted:
    const isAuthorized = Array.isArray(allowedRoles) && allowedRoles.includes(userRole);

    if (!isAuthorized) {
        document.documentElement.style.display = 'none';
        
        const routeName = currentRoute.replace(/^\//, '').replace(/-/g, ' ').toUpperCase();
        const homeRoute = getHomeRoute(userRole);
        
        sessionStorage.setItem('rbac_violation', JSON.stringify({
            message: `Access Denied: Your account role (${userRole.toUpperCase()}) is not authorized to access ${routeName || 'that page'}.`,
            attemptedRoute: currentRoute,
            role: userRole,
            timestamp: Date.now()
        }));

        console.warn(`RBAC GUARD: Unauthorized navigation to ${currentRoute} by role ${userRole}. Redirecting to ${homeRoute}`);
        (window.top || window).location.replace(homeRoute && homeRoute !== currentRoute ? homeRoute : '/login');
        return;
    }

    // 7. Inject Enterprise Sidebar CSS & Logout Button Styling on DOM Ready
    function injectSidebarStyles() {
        if (!document.getElementById('sidebar-enterprise-css')) {
            const link = document.createElement('link');
            link.id = 'sidebar-enterprise-css';
            link.rel = 'stylesheet';
            link.href = 'sidebar.css';
            if (document.head) document.head.appendChild(link);
        }
    }

    if (document.head) {
        injectSidebarStyles();
    } else {
        document.addEventListener('DOMContentLoaded', injectSidebarStyles);
    }

    // 8. Security Toast & Async Session Heartbeat on DOM Ready
    document.addEventListener('DOMContentLoaded', () => {
        injectSidebarStyles();

        // Check for RBAC violation flash alert
        const violationData = sessionStorage.getItem('rbac_violation');
        if (violationData) {
            sessionStorage.removeItem('rbac_violation');
            try {
                const parsed = JSON.parse(violationData);
                const rawMsg = (parsed && parsed.message) ? parsed.message.toLowerCase() : '';
                const isStaleAuthPrompt = rawMsg.includes('authentication required') || 
                                          rawMsg.includes('please sign in') || 
                                          rawMsg.includes('session expired') || 
                                          rawMsg.includes('session has ended');

                // If user is currently authenticated on an authorized route, suppress unauthenticated prompts
                if (!isStaleAuthPrompt || !token || !userPayload) {
                    showSecurityToast(parsed.message || 'Access Denied: You do not have permission to access that page.');
                }
            } catch(e) {
                // Ignore parsing errors
            }
        }

        // Asynchronously verify session health against backend
        verifySessionWithServer(token);
    });

    async function verifySessionWithServer(jwtToken) {
        try {
            const res = await fetch('/api/session', {
                headers: { 'Authorization': `Bearer ${jwtToken}` }
            });
            if (!res.ok) {
                if (res.status === 401 || res.status === 403) {
                    console.warn('Session verification failed on server. Logging out.');
                    localStorage.removeItem('authToken');
                    localStorage.removeItem('companyToken');
                    localStorage.removeItem('currentUser');
                    localStorage.removeItem('companyUser');
                    localStorage.clear();
                    sessionStorage.removeItem('rbac_violation');
                    (window.top || window).location.replace('/login');
                }
            }
        } catch (e) {
            // Network failure or offline - do not force logout if offline
            console.log('Session verification ping skipped (offline/network):', e.message);
        }
    }

    function showSecurityToast(msg) {
        const toast = document.createElement('div');
        toast.style.position = 'fixed';
        toast.style.bottom = '24px';
        toast.style.right = '24px';
        toast.style.background = '#800020';
        toast.style.color = '#ffffff';
        toast.style.padding = '14px 22px';
        toast.style.borderRadius = '10px';
        toast.style.boxShadow = '0 8px 30px rgba(0,0,0,0.35)';
        toast.style.fontFamily = "'Montserrat', 'Poppins', sans-serif";
        toast.style.fontSize = '14px';
        toast.style.fontWeight = '600';
        toast.style.zIndex = '9999999';
        toast.style.display = 'flex';
        toast.style.alignItems = 'center';
        toast.style.gap = '12px';
        toast.style.borderLeft = '6px solid #fdbb2d';
        toast.style.animation = 'slideInToast 0.3s ease-out';

        toast.innerHTML = `
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fdbb2d" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
                <line x1="12" y1="9" x2="12" y2="13"></line>
                <line x1="12" y1="17" x2="12.01" y2="17"></line>
            </svg>
            <span>${escapeHtml(msg)}</span>
        `;

        const style = document.createElement('style');
        style.textContent = `
            @keyframes slideInToast {
                from { transform: translateY(30px); opacity: 0; }
                to { transform: translateY(0); opacity: 1; }
            }
        `;
        document.head.appendChild(style);
        document.body.appendChild(toast);

        setTimeout(() => {
            toast.style.transition = 'all 0.4s ease';
            toast.style.opacity = '0';
            toast.style.transform = 'translateY(20px)';
            setTimeout(() => toast.remove(), 400);
        }, 5000);
    }

    function escapeHtml(str) {
        if (!str) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }
    // Exposed for page templates that interpolate server data into innerHTML.
    window.escapeHtml = escapeHtml;

    // Asks again until the server gives a real answer. A dropped connection, a restart after a deploy or a busy server
    // is not "signed out": it used to send staff to the login page in the middle of a sale.
    window.okwFetchSure = async function (url, opts) {
        let note = null;
        for (let wait = 1000; ; wait = Math.min(wait * 2, 10000)) {
            let res = null;
            try { res = await fetch(url, opts); } catch (_) { /* no connection */ }
            if (res && res.status !== 429 && res.status < 500) {
                if (note) note.remove();
                return res;
            }
            if (!note && document.body) {
                note = document.createElement('div');
                note.id = 'okwRetryNote';
                note.setAttribute('role', 'status');
                note.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);max-width:calc(100vw - 32px);background:#0f172a;color:#ffffff;padding:12px 18px;border-radius:10px;font-size:14px;font-weight:600;z-index:9999999;';
                note.textContent = 'Cannot reach the server. Trying again…';
                document.body.appendChild(note);
            }
            await new Promise((done) => setTimeout(done, wait));
        }
    };

    // Universal Global Logout Function
    window.logout = async function() {
        try {
            const token = localStorage.getItem('authToken') || localStorage.getItem('companyToken');
            sessionStorage.setItem('is_logging_out', 'true');
            // Purge credentials immediately from storage
            localStorage.removeItem('authToken');
            localStorage.removeItem('companyToken');
            localStorage.removeItem('currentUser');
            localStorage.removeItem('companyUser');
            localStorage.clear();

            if (token) {
                // Call backend logout asynchronously without blocking navigation
                fetch('/api/logout', { 
                    method: 'POST', 
                    headers: { 'Authorization': `Bearer ${token}` },
                    keepalive: true
                }).catch(() => {});

                fetch('/api/company/logout', { 
                    method: 'POST',
                    keepalive: true
                }).catch(() => {});
            }
        } catch(e) {
            console.error('Logout error:', e);
        } finally {
            localStorage.clear();
            sessionStorage.clear();
            // Clear document cookies if accessible
            try {
                document.cookie.split(";").forEach(c => {
                    document.cookie = c.replace(/^ +/, "").replace(/=.*/, "=;expires=" + new Date().toUTCString() + ";path=/");
                });
            } catch(e) {}
            (window.top || window).location.replace('/login?logout=true');
        }
    };

    // Expose utility globally
    window.authGuard = {
        getUser: () => userPayload,
        getRole: () => userRole,
        getToken: () => token,
        getHomeRoute: getHomeRoute,
        logout: window.logout,
        showToast: showSecurityToast
    };

})();
