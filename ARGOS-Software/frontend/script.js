/* ARGOS — Drone Detection Dashboard
   Simple frontend: Leaflet map, confirmed history, and operator YES/NO review.
   Live marker is displayed only with valid GPS. */

// FastAPI is expected on the same computer that serves this page, port 8000.
const API_URL = `http://${window.location.hostname}:8000`;
const DEFAULT_MAP_CENTER = [55.4038, 10.4021];
const MAP_ZOOM = 15;

const el = (id) => document.getElementById(id);
const reviewOverlay = el('review-overlay');
const reviewPhoto = el('review-photo');
const reviewBackdrop = el('review-backdrop');
const reviewFrame = el('review-photo-frame');
const reviewOutline = el('review-photo-outline');
const reviewBox = el('review-box');
const approveButton = el('approve-button');
const rejectButton = el('reject-button');
const reviewError = el('review-error');

let initialPosition = DEFAULT_MAP_CENTER;
try {
    const saved = JSON.parse(sessionStorage.getItem('argos-last-confirmed-position'));
    if (validCoordinates(saved?.latitude, saved?.longitude)) {
        initialPosition = [saved.latitude, saved.longitude];
    }
} catch (_) { /* Private browsing may disable storage */ }

const map = L.map('map').setView(initialPosition, 13);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19
}).addTo(map);

// Live drone and track are independent of confirmed detection markers.
// Original SVG pictograms; no image requests or external icon dependencies.
const droneIcon = L.divIcon({
    className: 'argos-map-icon', iconSize: [42, 42], iconAnchor: [21, 21], popupAnchor: [0, -20],
    html: `<svg viewBox="0 0 42 42" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <circle cx="21" cy="21" r="19" fill="#00978D" stroke="#12354E" stroke-width="2.5"/>
      <g fill="none" stroke="#FFEFAE" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
        <path d="M14 14l14 14m0-14L14 28"/><circle cx="12" cy="12" r="4.7"/><circle cx="30" cy="12" r="4.7"/>
        <circle cx="12" cy="30" r="4.7"/><circle cx="30" cy="30" r="4.7"/>
        <rect x="16.7" y="16.7" width="8.6" height="8.6" rx="2.3" fill="#12354E"/>
      </g></svg>`
});
const personIcon = L.divIcon({
    className: 'argos-map-icon', iconSize: [34, 42], iconAnchor: [17, 40], popupAnchor: [0, -38],
    html: `<svg viewBox="0 0 34 42" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M17 40S2 27 2 17a15 15 0 1 1 30 0c0 10-15 23-15 23Z" fill="#007190" stroke="#12354E" stroke-width="2"/>
      <g stroke="#FFEFAE" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" fill="none">
        <circle cx="17" cy="10" r="3" fill="#FFEFAE" stroke="none"/>
        <path d="M17 15v7m-6-4 6-3 6 3m-6 4-4 7m4-7 4 7"/>
      </g></svg>`
});
const droneMarker = L.marker([0, 0], {
    icon: droneIcon, title: 'Live drone position', alt: 'Live drone position', zIndexOffset: 500
}).bindPopup('Live drone position', {autoPan: false});
const trackLine = L.polyline([], {color: '#00978D', weight: 4, opacity: 0.85}).addTo(map);
let centeredMission = null;
let missionState = null;
let missionBusy = false;

const confirmedLayer = L.layerGroup().addTo(map);
const markerById = new Map();
let selectedId = null;
let lastDetectionsJSON = null;
let currentCandidate = null;
let reviewBusy = false;
let checkingCandidates = false;
let loadingConfirmed = false;
let nextReviewAllowedAt = 0;
let highlightLayer = null;
let flightSequence = 0;

function validCoordinates(lat, lon) {
    return typeof lat === 'number' && typeof lon === 'number'
        && Number.isFinite(lat) && Number.isFinite(lon)
        && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

function formatTime(value) {
    if (!value) return '—';
    const time = new Date(value);
    return Number.isNaN(time.getTime()) ? value : time.toLocaleString('en-GB');
}

function updateClock() {
    el('current-time').textContent = new Date().toLocaleTimeString('en-GB', {
        hour12: false
    });
}

function setApiStatus(connected) {
    const status = el('api-status');
    status.classList.remove('connecting', 'offline');
    if (connected) {
        el('api-status-text').textContent = 'API CONNECTED';
        el('connection-message').textContent = 'Confirmed detections from FastAPI / SQLite';
    } else {
        status.classList.add('offline');
        el('api-status-text').textContent = 'API OFFLINE';
        el('connection-message').textContent = 'Cannot reach FastAPI — history may be outdated';
    }
}

function detectionDetails(detection) {
    return [
        ['OBJECT', 'Person'],
        ['CONFIDENCE', `${Math.round(detection.confidence * 100)}%`],
        ['ALTITUDE (LOCAL)', Number.isFinite(detection.altitude) ? `${detection.altitude.toFixed(2)} m` : '—'],
        ['CAPTURE TIME', formatTime(detection.timestamp)],
        ['CAPTURE GPS (DRONE)', coordinateText(detection)]
    ];
}

function renderDetails(container, detection) {
    container.replaceChildren();
    for (const [label, value] of detectionDetails(detection)) {
        const field = document.createElement('div');
        field.className = 'selected-field';
        if (label === 'CAPTURE GPS (DRONE)') field.classList.add('wide-field');
        const name = document.createElement('p');
        name.textContent = label;
        const data = document.createElement('h3');
        data.textContent = value;
        field.append(name, data);
        container.append(field);
    }
}

function showSelectedDetection(detection) {
    const panel = el('selected-detection');
    panel.replaceChildren();
    const grid = document.createElement('div');
    grid.className = 'selected-grid';
    renderDetails(grid, detection);
    const actions = document.createElement('div');
    actions.className = 'selected-actions';
    const addAction = (label, fn, className = '') => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = className;
        button.textContent = label;
        button.addEventListener('click', fn);
        actions.append(button);
        return button;
    };
    const view = addAction('VIEW CAPTURE', () => openCapture(detection));
    view.disabled = !captureURL(detection);
    addAction('COPY DETAILS', () => copyDetectionDetails(detection));
    addAction('REMOVE DETECTION', () => askRemove(detection), 'danger-action');
    panel.append(grid, actions);
}

function captureURL(detection) {
    return typeof detection.image_url === 'string' && /^\/uploads\/[a-zA-Z0-9_.-]+$/.test(detection.image_url)
        ? `${API_URL}${detection.image_url}` : null;
}

function openCapture(detection) {
    const src = captureURL(detection);
    if (!src) return;
    el('capture-title').textContent = `CONFIRMED CAPTURE #${detection.id}`;
    renderDetails(el('capture-metadata'), detection);
    el('capture-photo-error').textContent = 'Photo could not be loaded.';
    el('capture-photo-error').hidden = true;
    el('confirmed-photo').hidden = false;
    confirmedViewer.reset();
    confirmedCapture = { id: detection.id, src };
    el('download-confirmed').disabled = true;
    el('confirmed-photo').src = src;
    el('capture-dialog').showModal();
    requestAnimationFrame(() => { confirmedViewer.refresh(); updateDownloadButton(); });
}

el('confirmed-photo').addEventListener('load', () => { confirmedViewer.refresh(); updateDownloadButton(); });
el('confirmed-photo').addEventListener('error', () => {
    el('download-confirmed').disabled = true;
    el('confirmed-photo').hidden = true;
    el('capture-photo-error').hidden = false;
});
el('close-capture').addEventListener('click', () => el('capture-dialog').close());

// Keep feedback separate from UNDO. The server stores removed records,
// so restoration works even after a browser refresh or backend restart.
let latestRemovedId = null;
let undoBusy = false;
let undoRequestVersion = 0;
let noticeVersion = 0;
function showOperatorNotice(message) {
    const version = ++noticeVersion;
    el('operator-notice-text').textContent = message;
    el('operator-notice').hidden = false;
    setTimeout(() => {
        if (version === noticeVersion) el('operator-notice').hidden = true;
    }, 3500);
}
el('dismiss-notice').addEventListener('click', () => {
    ++noticeVersion;
    el('operator-notice').hidden = true;
});

function renderUndoButton() {
    const button = el('undo-removal');
    button.disabled = undoBusy || removalBusy || latestRemovedId === null;
    button.title = latestRemovedId === null
        ? 'No removed detections to restore'
        : `Restore detection #${latestRemovedId}`;
    button.setAttribute('aria-label', button.title);
}

async function updateUndoState() {
    const version = ++undoRequestVersion;
    try {
        const response = await fetch(`${API_URL}/detections/removed/latest`, {
            cache: 'no-store', signal: AbortSignal.timeout(5000)
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (version !== undoRequestVersion) return;
        latestRemovedId = Number.isInteger(data.id) ? data.id : null;
    } catch (error) {
        if (version !== undoRequestVersion) return;
        latestRemovedId = null;
        console.error('ARGOS: could not check removed detections', error);
    }
    renderUndoButton();
}

async function copyDetectionDetails(detection) {
    const text = [
        `ARGOS — Detection #${detection.id}`,
        'Status: Operator confirmed',
        ...detectionDetails(detection).map(([label, value]) => `${label}: ${value}`),
        'Capture timestamp (source): ' + (detection.timestamp || '—'),
        'GPS is the drone position at capture, not a verified ground position of the person.'
    ].join('\n');
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
        } else {
            const field = document.createElement('textarea');
            field.value = text;
            field.style.position = 'fixed';
            field.style.opacity = '0';
            document.body.append(field);
            field.select();
            let copied;
            try { copied = document.execCommand('copy'); } finally { field.remove(); }
            if (!copied) throw new Error('Clipboard unavailable');
        }
        showOperatorNotice('Detection details copied.');
    } catch (error) {
        showOperatorNotice('Could not copy details. Check browser clipboard permissions.');
    }
}

let removalTarget = null;
let removalBusy = false;
function askRemove(detection) {
    removalTarget = detection.id;
    el('remove-description').textContent = `Remove confirmed detection #${detection.id}?`;
    el('remove-error').textContent = '';
    el('remove-dialog').showModal();
}
el('cancel-remove').addEventListener('click', () => {
    if (!removalBusy) el('remove-dialog').close();
});
el('remove-dialog').addEventListener('cancel', event => {
    if (removalBusy) event.preventDefault();
});

// Wait for any earlier history request so it cannot overwrite our refresh.
async function refreshConfirmedHistory() {
    while (loadingConfirmed) await new Promise(resolve => setTimeout(resolve, 50));
    lastDetectionsJSON = null;
    await loadDetections();
}

el('confirm-remove').addEventListener('click', async () => {
    if (removalBusy || undoBusy || removalTarget === null) return;
    removalBusy = true;
    renderUndoButton();
    const id = removalTarget;
    el('confirm-remove').disabled = true;
    el('cancel-remove').disabled = true;
    el('remove-error').textContent = '';
    try {
        const response = await fetch(`${API_URL}/detections/${id}/remove`, {
            method: 'POST', signal: AbortSignal.timeout(5000)
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        el('remove-dialog').close();
        if (selectedId === id) selectedId = null;
        map.closePopup();
        if (highlightLayer) {
            map.removeLayer(highlightLayer);
            highlightLayer = null;
        }
        await refreshConfirmedHistory();
        await updateUndoState();
        showOperatorNotice(`Detection #${id} removed. Use UNDO to restore.`);
    } catch (error) {
        el('remove-error').textContent = 'Could not remove detection. Please try again.';
    } finally {
        removalBusy = false;
        renderUndoButton();
        el('confirm-remove').disabled = false;
        el('cancel-remove').disabled = false;
    }
});
el('undo-removal').addEventListener('click', async () => {
    const id = latestRemovedId;
    if (id === null || undoBusy || removalBusy) return;
    undoBusy = true;
    renderUndoButton();
    try {
        const response = await fetch(`${API_URL}/detections/${id}/restore`, {
            method: 'POST', signal: AbortSignal.timeout(5000)
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        selectedId = id;
        await refreshConfirmedHistory();
        showOperatorNotice(`Detection #${id} restored.`);
    } catch (error) {
        showOperatorNotice('Could not restore detection. Try UNDO again.');
    } finally {
        await updateUndoState();
        undoBusy = false;
        renderUndoButton();
    }
});

function selectDetection(detection, shouldFly = false) {
    selectedId = detection.id;
    showSelectedDetection(detection);
    for (const item of document.querySelectorAll('.detection-item')) {
        item.classList.toggle('active', Number(item.dataset.id) === selectedId);
    }
    if (shouldFly && validCoordinates(detection.latitude, detection.longitude)) flyToDetection(detection);
}

// Navigate ONLY to the supplied detection coordinates; never to the demo marker.
// Leaflet's moveend event is registered after any invalidateSize() calls, so
// opening a popup cannot interrupt the flight animation.
function flyToDetection(detection) {
    const lat = detection.latitude;
    const lon = detection.longitude;
    if (!validCoordinates(lat, lon)) {
        console.error('ARGOS: invalid capture GPS', detection);
        return;
    }

    const target = L.latLng(lat, lon);
    const sequence = ++flightSequence;
    map.stop();
    map.closePopup();
    map.invalidateSize({ pan: false });
    console.info('ARGOS flight', {
        from: map.getCenter(), to: { latitude: lat, longitude: lon },
        detectionId: detection.id
    });

    const finish = () => {
        if (sequence !== flightSequence) return;
        const marker = markerById.get(detection.id);
        if (marker) marker.openPopup();
        console.info('ARGOS arrival', map.getCenter());
    };
    if (map.getCenter().distanceTo(target) < 20 && map.getZoom() === MAP_ZOOM) {
        finish();
        return;
    }

    map.once('moveend', finish);
    map.flyTo(target, MAP_ZOOM, { duration: 2.6, easeLinearity: 0.22 });
}

function createPopup(detection) {
    const popup = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = 'Person confirmed';
    popup.appendChild(title);
    for (const line of [
        `Confidence: ${Math.round(detection.confidence * 100)}%`,
        `Captured: ${formatTime(detection.timestamp)}`,
        `Drone GPS at capture: ${coordinateText(detection)}`
    ]) {
        popup.append(document.createElement('br'), document.createTextNode(line));
    }
    return popup;
}

function createHistoryCard(detection) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'detection-item';
    button.dataset.id = detection.id;
    const icon = document.createElement('div');
    icon.className = 'detection-icon';
    icon.textContent = '!';
    const details = document.createElement('div');
    details.className = 'detection-info';
    const heading = document.createElement('h3');
    heading.textContent = 'Person detected';
    const confidence = document.createElement('p');
    confidence.textContent = `Confidence: ${Math.round(detection.confidence * 100)}%`;
    const time = document.createElement('span');
    time.textContent = formatTime(detection.timestamp);
    details.append(heading, confidence, time);
    button.append(icon, details);
    button.addEventListener('click', () => selectDetection(detection, true));
    return button;
}

async function loadDetections() {
    if (loadingConfirmed) return;
    loadingConfirmed = true;
    try {
        const response = await fetch(`${API_URL}/detections`, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const detections = await response.json();
        if (!Array.isArray(detections)) throw new Error('Invalid detections response');
        setApiStatus(true);

        const json = JSON.stringify(detections);
        if (json === lastDetectionsJSON) return;
        lastDetectionsJSON = json;
        const history = el('detection-list');
        const previousScroll = history.scrollTop;
        history.replaceChildren();
        confirmedLayer.clearLayers();
        markerById.clear();

        el('detection-count').textContent = detections.length;
        el('history-count').textContent = `${detections.length} EVENTS`;
        el('last-detection').textContent = detections.length
            ? formatTime(detections[0].timestamp) : '—';

        for (const detection of detections) {
            history.appendChild(createHistoryCard(detection));
            if (!validCoordinates(detection.latitude, detection.longitude)) continue;
            const marker = L.marker([detection.latitude, detection.longitude], {
                icon: personIcon, title: `Confirmed detection #${detection.id}`,
                alt: 'Confirmed person — drone position at capture'
            }).addTo(confirmedLayer);
            marker.bindPopup(createPopup(detection), { autoPan: false });
            marker.on('click', () => selectDetection(detection, false));
            markerById.set(detection.id, marker);
        }
        if (!detections.length) {
            selectedId = null;
            const empty = document.createElement('p');
            empty.className = 'empty-message';
            empty.textContent = 'No confirmed detections yet';
            history.appendChild(empty);
            el('selected-detection').textContent = 'No detection selected';
        } else {
            const selected = detections.find(d => d.id === selectedId) || detections[0];
            selectDetection(selected, false);  // no unexpected map movement
        }
        history.scrollTop = previousScroll;
    } catch (error) {
        setApiStatus(false);
        console.error('ARGOS: FastAPI /detections error', error);
    } finally {
        loadingConfirmed = false;
    }
}

// Compute the rectangle of the *visible* image after object-fit:contain.
// Bounding-box percentages must apply to the photograph, not blurred margins.
function positionBoundingBox() {
    if (reviewOverlay.hidden || !reviewPhoto.naturalWidth || !reviewPhoto.naturalHeight) return;
    const r = {width: reviewPhoto.clientWidth, height: reviewPhoto.clientHeight};
    const scale = Math.min(r.width / reviewPhoto.naturalWidth,
                           r.height / reviewPhoto.naturalHeight);
    const width = reviewPhoto.naturalWidth * scale;
    const height = reviewPhoto.naturalHeight * scale;
    const left = (r.width - width) / 2;
    const top = (r.height - height) / 2;

    Object.assign(reviewOutline.style, {
        left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`
    });
    reviewOutline.hidden = false;

    if (!currentCandidate) return;
    const candidate = currentCandidate;
    const values = [candidate.box_x, candidate.box_y, candidate.box_width, candidate.box_height];
    if (!values.every(x => x !== null && x !== undefined)) {
        reviewBox.hidden = true;
        return;
    }
    Object.assign(reviewBox.style, {
        left: `${left + width * candidate.box_x / 100}px`,
        top: `${top + height * candidate.box_y / 100}px`,
        width: `${width * candidate.box_width / 100}px`,
        height: `${height * candidate.box_height / 100}px`
    });
    reviewBox.hidden = false;
}

reviewPhoto.addEventListener('load', () => {
    positionBoundingBox();
    reviewViewer.refresh();
});
reviewPhoto.addEventListener('error', () => {
    reviewViewer.reset();
    reviewError.textContent = 'Photo could not be loaded from the server.';
    reviewOutline.hidden = true;
    reviewBox.hidden = true;
});

function displayCandidate(candidate) {
    reviewViewer.reset();
    currentCandidate = candidate;
    notifyCandidate(candidate.id);
    reviewError.textContent = '';
    reviewOutline.hidden = true;
    reviewBox.hidden = true;
    el('review-confidence').textContent =
        `Confidence: ${Math.round(candidate.confidence * 100)}%`;
    el('review-location').textContent =
        `Drone GPS at capture: ${coordinateText(candidate)}`;
    reviewOverlay.hidden = false;
    const src = `${API_URL}${candidate.image_url}`;
    reviewBackdrop.src = src;
    reviewPhoto.src = src;
    requestAnimationFrame(positionBoundingBox);
}

async function checkPendingDetections() {
    if (reviewBusy || checkingCandidates || Date.now() < nextReviewAllowedAt) return;
    checkingCandidates = true;
    try {
        const response = await fetch(`${API_URL}/candidates`, { cache: 'no-store' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const candidates = await response.json();
        if (!Array.isArray(candidates)) throw new Error('Invalid candidates response');
        if (reviewBusy) return;
        if (!candidates.length) {
            reviewViewer.reset();
            currentCandidate = null;
            reviewOverlay.hidden = true;
            return;
        }
        if (currentCandidate?.id !== candidates[0].id) displayCandidate(candidates[0]);
    } catch (error) {
        console.error('ARGOS: FastAPI /candidates error', error);
        if (!reviewOverlay.hidden) reviewError.textContent = 'Cannot check for new detections.';
    } finally {
        checkingCandidates = false;
    }
}

function nextAnimationFrame() {
    return new Promise(resolve => requestAnimationFrame(resolve));
}

async function showConfirmedCapture(result) {
    const lat = result.latitude;
    const lon = result.longitude;
    if (!validCoordinates(lat, lon)) {
        selectedId = result.detection_id;
        await loadDetections();
        return;
    }
    selectedId = result.detection_id;
    try {
        sessionStorage.setItem('argos-last-confirmed-position', JSON.stringify({
            latitude: lat, longitude: lon
        }));
    } catch (_) { /* storage optional */ }

    // Let CSS reveal the map before running Leaflet animation.
    await nextAnimationFrame();
    await nextAnimationFrame();
    map.invalidateSize({ pan: false });

    // Start the flight BEFORE downloading/redrawing history.
    // Otherwise an unrelated redraw might make navigation appear to jump.
    flyToDetection({ id: result.detection_id, latitude: lat, longitude: lon });
    await loadDetections();

    if (highlightLayer) map.removeLayer(highlightLayer);
    const circle = L.circle([lat, lon], {
        radius: 100, color: '#FFEFAE', fillColor: '#00978D',
        fillOpacity: 0.20, weight: 3
    }).addTo(map);
    highlightLayer = circle;
    setTimeout(() => {
        if (highlightLayer === circle) {
            map.removeLayer(circle);
            highlightLayer = null;
        }
    }, 10000);
}

async function submitDecision(approved) {
    if (!currentCandidate || reviewBusy) return;
    reviewBusy = true;
    approveButton.disabled = true;
    rejectButton.disabled = true;
    reviewError.textContent = '';
    const candidateId = currentCandidate.id;
    try {
        const response = await fetch(`${API_URL}/candidates/${candidateId}/decision`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ approved })
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const result = await response.json();

        reviewViewer.reset();
        currentCandidate = null;
        reviewOverlay.hidden = true;
        nextReviewAllowedAt = Date.now() + (approved ? 5500 : 800);
        if (approved) {
            await showConfirmedCapture(result);
        }
        // NO: the backend deletes the candidate and photo; nothing in history.
    } catch (error) {
        console.error('ARGOS: decision error', error);
        reviewError.textContent = 'Could not save your decision. Please try again.';
        // If decision itself failed, keep the current photograph available.
        if (currentCandidate) reviewOverlay.hidden = false;
    } finally {
        reviewBusy = false;
        approveButton.disabled = false;
        rejectButton.disabled = false;
        checkPendingDetections();
    }
}

approveButton.addEventListener('click', () => submitDecision(true));
rejectButton.addEventListener('click', () => submitDecision(false));
window.addEventListener('resize', () => {
    map.invalidateSize({ pan: false });
    positionBoundingBox();
});

function coordinateText(data) {
    return validCoordinates(data.latitude, data.longitude)
        ? `${data.latitude.toFixed(6)}, ${data.longitude.toFixed(6)}` : '— (no GPS fix)';
}

function renderTelemetry(data) {
    missionState = data;
    const connected = data.connected === true;
    el('drone-indicator').classList.toggle('connected', connected);
    el('drone-live-label').textContent = connected ? 'LIVE' : 'OFFLINE';
    el('drone-status-title').textContent = connected ? 'Drone connected' : 'Drone not connected';
    el('drone-status-description').textContent = connected ? 'MAVLink telemetry: connected' : 'MAVLink telemetry: not connected';
    el('drone-altitude').textContent = connected && Number.isFinite(data.altitude) ? data.altitude.toFixed(2) : '—';
    el('drone-battery').textContent = connected && Number.isFinite(data.battery) ? Math.round(data.battery) : '—';
    const gps = connected && validCoordinates(data.latitude, data.longitude);
    el('drone-gps').textContent = gps ? coordinateText(data) : '—';
    el('map-gps-status').textContent = gps ? 'LIVE GPS' : 'GPS unavailable';
    const button = el('mission-button');
    button.textContent = data.desired_running ? 'STOP MISSION' : 'START MISSION';
    button.classList.toggle('active', !!data.desired_running);
    button.disabled = missionBusy || (!data.agent_online && !data.desired_running);
    el('mission-state').textContent = !data.agent_online ? 'Raspberry Pi offline' :
        data.error ? data.error : data.desired_running ? (data.running ? 'Mission running' : 'Starting…') :
        (data.running ? 'Stopping…' : 'Ready / standby');
    if (Array.isArray(data.path)) {
        trackLine.setLatLngs(data.path);
        el('map-route-status').textContent = `TRACK: ${data.path.reduce((sum, segment) => sum + segment.length, 0)} POINTS`;
    }
    if (gps) {
        const position = [data.latitude, data.longitude];
        droneMarker.setLatLng(position);
        if (!map.hasLayer(droneMarker)) droneMarker.addTo(map);
        // Center once, never fight operator navigation to a detection.
        if (centeredMission !== data.mission_id && reviewOverlay.hidden && selectedId === null) {
            centeredMission = data.mission_id;
            map.setView(position, 15);
        }
    } else if (map.hasLayer(droneMarker)) map.removeLayer(droneMarker);
}

async function updateDroneTelemetry() {
    try {
        const response = await fetch(`${API_URL}/telemetry`, {cache: 'no-store', signal: AbortSignal.timeout(2500)});
        if (!response.ok) throw new Error('Telemetry unavailable');
        renderTelemetry(await response.json());
    } catch (error) {
        renderTelemetry({connected: false, agent_online: false, desired_running: missionState?.desired_running});
    } finally { setTimeout(updateDroneTelemetry, 1000); }
}

el('mission-button').addEventListener('click', async () => {
    if (missionBusy || !missionState) return;
    missionBusy = true;
    el('mission-button').disabled = true;
    try {
        const response = await fetch(`${API_URL}/mission`, {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({running: !missionState.desired_running}), signal: AbortSignal.timeout(2500)
        });
        if (!response.ok) throw new Error('Command rejected');
        const command = await response.json();
        renderTelemetry({...missionState, desired_running: command.running});
    } catch (error) { el('mission-state').textContent = 'Command failed — check connection'; }
    finally { missionBusy = false; }
});


// Spoken review notification: user gesture enables speech in the browser.
let soundEnabled = false;
const announcedCandidates = new Set();
const soundButton = el('sound-toggle');
const speechEngine = window.speechSynthesis;
// Request voices early; some browsers populate the list asynchronously.
if (speechEngine) speechEngine.getVoices();
function renderSoundButton() {
    soundButton.textContent = soundEnabled ? 'SOUND ON' : 'ENABLE SOUND';
    soundButton.setAttribute('aria-pressed', String(soundEnabled));
    soundButton.title = soundEnabled ? 'Mute spoken detection alerts' : 'Enable spoken detection alerts';
}
function chooseAlertVoice() {
    const voices = speechEngine.getVoices().filter(v => /^en(?:[-_]|$)/i.test(v.lang));
    // Prefer an installed English voice to avoid depending on a cloud service.
    return voices.find(v => v.localService && /^en-US$/i.test(v.lang) && /zira|jenny|aria|samantha/i.test(v.name))
        || voices.find(v => v.localService && /^en-US$/i.test(v.lang))
        || voices.find(v => v.localService)
        || voices.find(v => /^en-US$/i.test(v.lang))
        || voices[0] || null;
}
function playDetectionVoice() {
    if (!soundEnabled || !speechEngine) return;
    const alert = new SpeechSynthesisUtterance('Person detected');
    const voice = chooseAlertVoice();
    if (voice) alert.voice = voice;
    alert.lang = voice?.lang || 'en-US';
    alert.rate = 0.9;
    alert.pitch = 1.08;
    alert.volume = 1;
    alert.onerror = event => {
        if (!soundEnabled || ['canceled', 'interrupted'].includes(event.error)) return;
        console.warn('ARGOS: spoken alert unavailable', event.error);
        showOperatorNotice('Voice alert unavailable. Check English speech voices and browser audio settings.');
    };
    speechEngine.speak(alert);
}
function notifyCandidate(id) {
    if (announcedCandidates.has(id)) return;
    announcedCandidates.add(id);
    if (announcedCandidates.size > 4096) announcedCandidates.delete(announcedCandidates.values().next().value);
    try { playDetectionVoice(); } catch (error) { console.warn('ARGOS: spoken alert unavailable', error); }
}
soundButton.addEventListener('click', () => {
    if (soundEnabled) {
        soundEnabled = false;
        speechEngine?.cancel();
        renderSoundButton();
        return;
    }
    try {
        if (!speechEngine || !window.SpeechSynthesisUtterance) throw new Error('Speech synthesis unavailable');
        soundEnabled = true;
        renderSoundButton();
        playDetectionVoice(); // confirmation spoken from the user gesture
    } catch (error) {
        soundEnabled = false;
        renderSoundButton();
        showOperatorNotice('Voice unavailable. Check browser audio settings.');
    }
});

// Inline zoom: no additional modal. The bounding box is in the same
// transformed layer as the original photo, so it remains aligned.
function createInlineViewer(frame, layer, photo, output) {
    let scale = 1, x = 0, y = 0, drag = null;
    function ready() { return photo.complete && photo.naturalWidth > 0 && !photo.hidden && frame.clientWidth > 0 && frame.clientHeight > 0; }
    function render() {
        const w = frame.clientWidth, h = frame.clientHeight;
        if (w && h && photo.naturalWidth && photo.naturalHeight) {
            const fit = Math.min(w / photo.naturalWidth, h / photo.naturalHeight);
            const maxX = Math.max(0, (photo.naturalWidth * fit * scale - w) / 2);
            const maxY = Math.max(0, (photo.naturalHeight * fit * scale - h) / 2);
            x = Math.max(-maxX, Math.min(maxX, x));
            y = Math.max(-maxY, Math.min(maxY, y));
        }
        if (scale === 1) x = y = 0;
        layer.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
        frame.classList.toggle('magnified', scale > 1);
        output.textContent = `${Math.round(scale * 100)}%`;
        output.hidden = scale === 1;
    }
    function zoom(next, cx = 0, cy = 0) {
        if (!ready()) return;
        const target = Math.max(1, Math.min(6, next));
        const ratio = target / scale;
        x = cx - (cx - x) * ratio;
        y = cy - (cy - y) * ratio;
        scale = target;
        render();
    }
    function finishDrag() {
        const old = drag; drag = null;
        frame.classList.remove('dragging');
        if (old && frame.hasPointerCapture(old.id)) frame.releasePointerCapture(old.id);
    }
    function reset() { finishDrag(); scale = 1; x = y = 0; render(); }
    frame.addEventListener('wheel', event => {
        if (!ready() || !event.deltaY) return;
        event.preventDefault();
        const rect = frame.getBoundingClientRect();
        zoom(scale * (event.deltaY < 0 ? 1.16 : 1 / 1.16),
            event.clientX - rect.left - frame.clientLeft - frame.clientWidth / 2,
            event.clientY - rect.top - frame.clientTop - frame.clientHeight / 2);
    }, { passive: false });
    frame.addEventListener('dblclick', event => { event.preventDefault(); reset(); });
    frame.addEventListener('pointerdown', event => {
        if (!ready() || scale <= 1 || event.button !== 0 || drag) return;
        drag = {id:event.pointerId, x:event.clientX, y:event.clientY, panX:x, panY:y};
        frame.setPointerCapture(event.pointerId);
        frame.classList.add('dragging');
        frame.focus({preventScroll:true});
        event.preventDefault();
    });
    frame.addEventListener('pointermove', event => {
        if (!drag || drag.id !== event.pointerId) return;
        x = drag.panX + event.clientX - drag.x;
        y = drag.panY + event.clientY - drag.y;
        render();
    });
    for (const name of ['pointerup','pointercancel','lostpointercapture']) {
        frame.addEventListener(name, event => { if (drag?.id === event.pointerId) finishDrag(); });
    }
    frame.addEventListener('keydown', event => {
        if (!ready()) return;
        switch (event.key) {
            case '+': case '=': zoom(scale * 1.5); break;
            case '-': zoom(scale / 1.5); break;
            case 'Home': case '0': reset(); break;
            case 'ArrowLeft': x += 35; render(); break;
            case 'ArrowRight': x -= 35; render(); break;
            case 'ArrowUp': y += 35; render(); break;
            case 'ArrowDown': y -= 35; render(); break;
            default: return;
        }
        event.preventDefault();
    });
    new ResizeObserver(render).observe(frame);
    return {reset, refresh:render};
}
const reviewViewer = createInlineViewer(reviewFrame, el('review-photo-layer'), reviewPhoto, el('review-zoom-level'));
const confirmedViewer = createInlineViewer(el('confirmed-photo-frame'), el('confirmed-photo-layer'), el('confirmed-photo'), el('confirmed-zoom-level'));
let confirmedCapture = null;
let downloadBusy = false;
function updateDownloadButton() {
    const photo = el('confirmed-photo');
    el('download-confirmed').disabled = downloadBusy || !confirmedCapture || photo.hidden || !photo.complete || !photo.naturalWidth;
}
el('capture-dialog').addEventListener('close', () => { confirmedViewer.reset(); confirmedCapture = null; updateDownloadButton(); });
el('download-confirmed').addEventListener('click', async () => {
    if (!confirmedCapture || downloadBusy) return;
    const capture = confirmedCapture;
    downloadBusy = true;
    updateDownloadButton();
    const error = el('capture-photo-error');
    error.hidden = true;
    try {
        const response = await fetch(capture.src, {cache:'no-store'});
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const blob = await response.blob();
        const ext = ({'image/jpeg':'jpg','image/png':'png','image/webp':'webp'})[blob.type.split(';')[0]];
        if (!ext) throw new Error('Unsupported photo format');
        const href = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = href;
        link.download = `ARGOS_detection_${capture.id}.${ext}`;
        document.body.append(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(href), 30000);
    } catch (e) {
        console.error('ARGOS: download failed', e);
        if (confirmedCapture === capture) { error.textContent = 'Photo download failed. Please try again.'; error.hidden = false; }
    } finally {
        downloadBusy = false;
        updateDownloadButton();
    }
});

updateClock();
loadDetections();
checkPendingDetections();
setInterval(updateClock, 1000);
setInterval(loadDetections, 5000);
updateUndoState();
setInterval(() => { if (!undoBusy && !removalBusy) updateUndoState(); }, 5000);
setInterval(checkPendingDetections, 500);

updateDroneTelemetry();
