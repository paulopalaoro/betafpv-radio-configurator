(function () {
    const inputOptions = ['Roll(A)', 'Pitch(E)', 'Throttle(T)', 'Yaw(R)', 'SA', 'SB', 'SC', 'SD', 'SE', 'SF'];
    const barColors = ['#f1453d', '#673fb4', '#2b98f0', '#1fbcd2', '#22c55e', '#58b857', '#d6e64a', '#ffc538', '#fc5830', '#7a5a49'];
    const state = {
        port: null,
        reader: null,
        writer: null,
        readLoopActive: false,
        rxBuffer: new Uint8Array(0),
        heartbeatTimer: null,
        saveInProgress: false,
        mavSeq: 0,
        channelValues: Array(10).fill(0),
        lastFrameAt: null,
        mixConfig: Array.from({ length: 10 }, (_, i) => ({
            input: inputOptions[Math.min(i, inputOptions.length - 1)],
            scale: 100,
            offset: 0,
            reverse: false,
        })),
    };

    const ui = {
        baudRate: document.getElementById('baudRate'),
        requestPortButton: document.getElementById('requestPortButton'),
        connectChip: document.getElementById('connectChip'),
        sendButton: document.getElementById('sendButton'),
        heartbeatButton: document.getElementById('heartbeatButton'),
        stopHeartbeatButton: document.getElementById('stopHeartbeatButton'),
        clearLogButton: document.getElementById('clearLogButton'),
        refreshButton: document.getElementById('refreshButton'),
        saveButton: document.getElementById('saveButton'),
        actionStatus: document.getElementById('actionStatus'),
        sendBox: document.getElementById('sendBox'),
        sendMode: document.getElementById('sendMode'),
        lineEnding: document.getElementById('lineEnding'),
        log: document.getElementById('log'),
        connectionState: document.getElementById('connectionState'),
        portState: document.getElementById('portState'),
        serialSupportPill: document.getElementById('serialSupportPill'),
        serialSupportText: document.getElementById('serialSupportText'),
        mixBars: document.getElementById('mixBars'),
        mixTableBody: document.getElementById('mixTableBody'),
        elrsStatus: document.getElementById('elrsStatus'),
        internalRadioSwitch: document.getElementById('internalRadioSwitch'),
        internalProtocol: document.getElementById('internalProtocol'),
        bindPhrasePanel: document.getElementById('bindPhrasePanel'),
        bindPhraseEditor: document.getElementById('bindPhraseEditor'),
        bindPhraseSwitch: document.getElementById('bindPhraseSwitch'),
        bindPhraseInput: document.getElementById('customBindPhraseInput'),
        uidBytesDisplay: document.getElementById('UidBytesDisplay'),
        expresslrsUidPanel: document.getElementById('setExpresslrsUidPanel'),
        expresslrsUidCommand: document.getElementById('command_set_expresslrs_uid'),
        metricRoll: document.getElementById('metricRoll'),
        metricPitch: document.getElementById('metricPitch'),
        metricThrottle: document.getElementById('metricThrottle'),
        metricYaw: document.getElementById('metricYaw'),
        metricLink: document.getElementById('metricLink'),
        metricFrame: document.getElementById('metricFrame'),
        gimbalLeft: document.getElementById('gimbalLeft'),
        gimbalRight: document.getElementById('gimbalRight'),
        navItems: Array.from(document.querySelectorAll('.nav')),
        tabLinks: Array.from(document.querySelectorAll('[data-tab-target]')),
        pages: Array.from(document.querySelectorAll('.page')),
    };

    function getStoredBool(key, fallback) {
        const raw = window.localStorage.getItem(key);
        if (raw === null) return fallback;
        return raw === 'true';
    }

    function getStoredText(key, fallback) {
        const raw = window.localStorage.getItem(key);
        return raw === null ? fallback : raw;
    }

    function appendLog(message) {
        const timestamp = new Date().toLocaleTimeString();
        ui.log.textContent += `[${timestamp}] ${message}\n`;
        ui.log.scrollTop = ui.log.scrollHeight;
    }

    function setSupportState(kind, message) {
        ui.serialSupportPill.className = `support ${kind}`.trim();
        ui.serialSupportText.textContent = message;
    }

    function setConnectionState(message) {
        ui.connectionState.textContent = message;
    }

    function setActionStatus(kind, message) {
        if (!ui.actionStatus) return;
        ui.actionStatus.className = `action-status ${kind}`.trim();
        ui.actionStatus.textContent = message;
    }

    function updateButtons() {
        const connected = Boolean(state.port && state.writer);
        ui.sendButton.disabled = !connected;
        ui.heartbeatButton.disabled = !connected || Boolean(state.heartbeatTimer);
        ui.stopHeartbeatButton.disabled = !state.heartbeatTimer;
        ui.saveButton.disabled = !connected || state.saveInProgress;
        ui.connectChip.classList.toggle('connected', connected);
        ui.connectChip.textContent = connected ? 'Live' : 'Link';
    }

    function setActiveTab(tabName) {
        ui.navItems.forEach((item) => item.classList.toggle('active', item.dataset.tab === tabName));
        ui.pages.forEach((page) => page.classList.toggle('active', page.dataset.page === tabName));
    }

    function describePort(info) {
        const parts = [];
        if (info.usbVendorId) parts.push(`VID 0x${info.usbVendorId.toString(16)}`);
        if (info.usbProductId) parts.push(`PID 0x${info.usbProductId.toString(16)}`);
        return parts.length ? parts.join(' | ') : 'Serial port selected';
    }

    function normalizeChannel(raw) {
        return Math.max(-100, Math.min(100, Math.round((raw * 200) / 2047 - 100)));
    }

    function getBytesFromWordArray(wordArray) {
        const result = [];
        result.push(wordArray.words[0] >>> 24);
        result.push((wordArray.words[0] >>> 16) & 0xff);
        result.push((wordArray.words[0] >>> 8) & 0xff);
        result.push(wordArray.words[0] & 0xff);
        result.push(wordArray.words[1] >>> 24);
        result.push((wordArray.words[1] >>> 16) & 0xff);
        result.push((wordArray.words[1] >>> 8) & 0xff);
        result.push(wordArray.words[1] & 0xff);
        result.push(wordArray.words[2] >>> 24);
        result.push((wordArray.words[2] >>> 16) & 0xff);
        result.push((wordArray.words[2] >>> 8) & 0xff);
        result.push(wordArray.words[2] & 0xff);
        result.push(wordArray.words[3] >>> 24);
        result.push((wordArray.words[3] >>> 16) & 0xff);
        return result;
    }

    function uidBytesFromText(text) {
        const bindingPhraseFull = `-DMY_BINDING_PHRASE="${text}"`;
        const bindingPhraseFullEncoded = CryptoJS.enc.Utf8.parse(bindingPhraseFull);
        const bindingPhraseHashed = CryptoJS.MD5(bindingPhraseFullEncoded);
        return getBytesFromWordArray(bindingPhraseHashed);
    }

    function canUseBindPhrase() {
        if (!ui.internalProtocol) return false;
        const protocol = String(ui.internalProtocol.value || '').toUpperCase();
        return protocol.includes('ELRS') || protocol.includes('SX1280');
    }

    function updateBindPhraseUI() {
        if (!ui.bindPhrasePanel || !ui.bindPhraseSwitch || !ui.bindPhraseEditor || !ui.expresslrsUidPanel || !ui.bindPhraseInput || !ui.uidBytesDisplay || !ui.expresslrsUidCommand) {
            return;
        }
        const bindAvailable = canUseBindPhrase();
        // First time on ELRS/SX1280: auto-enable the bind phrase editor.
        if (bindAvailable && window.localStorage.getItem('USE_BIND_PHRASE') === null) {
            ui.bindPhraseSwitch.checked = true;
        }
        const internalModuleEnabled = ui.internalRadioSwitch ? ui.internalRadioSwitch.checked : true;
        const useBindPhrase = ui.bindPhraseSwitch.checked;
        const bindPhrase = ui.bindPhraseInput.value.trim();
        ui.bindPhrasePanel.style.display = bindAvailable ? 'block' : 'none';
        ui.bindPhraseSwitch.disabled = !bindAvailable;
        if (!bindAvailable) {
            ui.bindPhraseSwitch.checked = false;
        }
        ui.bindPhraseEditor.style.display = bindAvailable && useBindPhrase && internalModuleEnabled ? 'block' : 'none';
        ui.expresslrsUidPanel.style.display = 'none';
        window.localStorage.setItem('USE_BIND_PHRASE', String(bindAvailable && useBindPhrase));
        if (!bindAvailable || !useBindPhrase || !internalModuleEnabled) {
            return;
        }
        window.localStorage.setItem('BIND_PHRASE', bindPhrase);
        if (bindPhrase.length >= 6) {
            const uidBytes = uidBytesFromText(bindPhrase);
            const uidText = uidBytes.join(',');
            ui.uidBytesDisplay.textContent = `UID Bytes: ${uidText}`;
            ui.expresslrsUidCommand.value = `set expresslrs_uid = ${uidText}`;
            ui.expresslrsUidPanel.style.display = 'block';
        } else {
            ui.uidBytesDisplay.textContent = 'bind phrase must be more then 6 characters';
        }
    }

    function parseChannelFrame(bytes) {
        if (bytes.length < 8 || bytes.length % 2 !== 0) return null;
        const channels = [];
        const pairCount = Math.floor(bytes.length / 2);
        for (let i = 0; i < pairCount; i += 1) {
            const raw = bytes[i * 2] | (bytes[i * 2 + 1] << 8);
            if (raw > 2047) return null;
            channels.push(normalizeChannel(raw));
        }
        return channels.length >= 4 ? channels : null;
    }

    function appendRxBuffer(chunk) {
        const merged = new Uint8Array(state.rxBuffer.length + chunk.length);
        merged.set(state.rxBuffer, 0);
        merged.set(chunk, state.rxBuffer.length);
        state.rxBuffer = merged;
    }

    function consumeChannelFramesFromBuffer() {
        const FRAME_SIZES = [20, 16]; // 10ch and 8ch variants used by original radios.
        const MIN_FRAME_BYTES = 16;
        let updated = false;

        while (state.rxBuffer.length >= MIN_FRAME_BYTES) {
            let frameStart = -1;
            let frameSize = 0;
            let parsedChannels = null;

            for (let i = 0; i < state.rxBuffer.length; i += 1) {
                let found = false;
                for (const size of FRAME_SIZES) {
                    if (i + size > state.rxBuffer.length) continue;
                    const candidate = state.rxBuffer.slice(i, i + size);
                    const parsed = parseChannelFrame(candidate);
                    if (parsed && parsed.length >= size / 2) {
                        frameStart = i;
                        frameSize = size;
                        parsedChannels = parsed;
                        found = true;
                        break;
                    }
                }
                if (found) break;
            }

            if (frameStart === -1) {
                state.rxBuffer = state.rxBuffer.slice(Math.max(0, state.rxBuffer.length - 19));
                break;
            }

            parsedChannels.slice(0, 10).forEach((channelValue, idx) => {
                state.channelValues[idx] = channelValue;
            });
            state.lastFrameAt = Date.now();
            updated = true;
            state.rxBuffer = state.rxBuffer.slice(frameStart + frameSize);
        }

        if (updated) {
            ui.elrsStatus.textContent = `Live channel frame detected at ${new Date(state.lastFrameAt).toLocaleTimeString()}.`;
            updateMixBars();
        }
    }

    function setStickPosition(element, x, y) {
        const clampedX = Math.max(-100, Math.min(100, x));
        const clampedY = Math.max(-100, Math.min(100, y));
        element.style.left = `${50 + clampedX * 0.38}%`;
        element.style.top = `${50 - clampedY * 0.38}%`;
    }

    function updateJoystickView() {
        const [roll, pitch, throttle, yaw] = state.channelValues;
        ui.metricRoll.textContent = String(roll);
        ui.metricPitch.textContent = String(pitch);
        ui.metricThrottle.textContent = String(throttle);
        ui.metricYaw.textContent = String(yaw);
        ui.metricLink.textContent = state.lastFrameAt ? 'Live' : 'Waiting';
        ui.metricFrame.textContent = state.lastFrameAt ? new Date(state.lastFrameAt).toLocaleTimeString() : 'Never';
        setStickPosition(ui.gimbalRight, roll, pitch);
        setStickPosition(ui.gimbalLeft, yaw, throttle);
    }

    function isLightHexColor(color) {
        if (!color || !color.startsWith('#')) return false;
        const hex = color.slice(1);
        const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
        if (full.length !== 6) return false;
        const r = parseInt(full.slice(0, 2), 16);
        const g = parseInt(full.slice(2, 4), 16);
        const b = parseInt(full.slice(4, 6), 16);
        if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return false;
        const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        return luminance >= 0.6;
    }

    function updateMixBars() {
        const labelDark = '#111';
        const labelActiveGreen = '#16A34A';
        state.channelValues.forEach((value, i) => {
            const fill = document.getElementById(`barFill${i}`);
            const label = document.getElementById(`barValue${i}`);
            if (!fill || !label) return;
            const fillPercent = Math.max(0, Math.min(100, (value + 100) / 2));
            fill.style.width = `${fillPercent}%`;
            label.textContent = String(value);
            const centerInsideFill = fillPercent >= 50;
            if (!centerInsideFill) {
                label.style.color = labelDark;
            } else {
                label.style.color = labelActiveGreen;
            }
        });
        updateJoystickView();
    }

    function renderMixBars() {
        ui.mixBars.innerHTML = '';
        for (let i = 0; i < 10; i += 1) {
            const row = document.createElement('ul');
            row.innerHTML = `<li class="name">CH${i + 1}</li><li><div class="meter"><div class="fill" id="barFill${i}" style="background:${barColors[i]}"></div><div class="val" id="barValue${i}">0</div></div></li>`;
            ui.mixBars.appendChild(row);
        }
    }

    function renderMixTable() {
        ui.mixTableBody.innerHTML = '';
        state.mixConfig.forEach((row, i) => {
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td>CH${i + 1}</td>
                <td><select data-index="${i}" data-field="input">${inputOptions.map((option) => `<option ${option === row.input ? 'selected' : ''}>${option}</option>`).join('')}</select></td>
                <td><input type="number" data-index="${i}" data-field="scale" min="1" max="100" value="${row.scale}"></td>
                <td><input type="number" data-index="${i}" data-field="offset" min="-100" max="100" value="${row.offset}"></td>
                <td><input type="checkbox" data-index="${i}" data-field="reverse" ${row.reverse ? 'checked' : ''}></td>
            `;
            ui.mixTableBody.appendChild(tr);
        });
    }

    async function requestPort() {
        try {
            state.port = await navigator.serial.requestPort({});
            ui.portState.textContent = describePort(state.port.getInfo());
            appendLog(`Port selected: ${describePort(state.port.getInfo())}`);
            updateButtons();
        } catch (error) {
            appendLog(`Port selection canceled or failed: ${error.message}`);
        }
    }

    async function connect() {
        if (!state.port) {
            appendLog('Select a COM port first.');
            return;
        }
        try {
            state.rxBuffer = new Uint8Array(0);
            await state.port.open({ baudRate: Number(ui.baudRate.value), dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' });
            state.writer = state.port.writable.getWriter();
            state.readLoopActive = true;
            setConnectionState('Connected');
            appendLog(`Connected at ${ui.baudRate.value} baud.`);
            setActionStatus('success', 'Connected. Ready to save settings.');
            updateButtons();
            startReading();
        } catch (error) {
            setConnectionState('Error');
            appendLog(`Connect failed: ${error.message}`);
            setActionStatus('error', `Connect failed: ${error.message}`);
            updateButtons();
        }
    }

    async function disconnect() {
        stopHeartbeat();
        state.readLoopActive = false;
        state.rxBuffer = new Uint8Array(0);
        try {
            if (state.reader) {
                await state.reader.cancel();
                state.reader.releaseLock();
                state.reader = null;
            }
        } catch (error) {
            appendLog(`Reader shutdown warning: ${error.message}`);
        }
        try {
            if (state.writer) {
                state.writer.releaseLock();
                state.writer = null;
            }
        } catch (error) {
            appendLog(`Writer shutdown warning: ${error.message}`);
        }
        try {
            if (state.port) await state.port.close();
            appendLog('Disconnected.');
        } catch (error) {
            appendLog(`Disconnect warning: ${error.message}`);
        }
        setConnectionState('Disconnected');
        if (state.saveInProgress) {
            setActionStatus('warn', 'Radio reboot in progress. Link dropped as expected. Reconnect in a few seconds.');
            state.saveInProgress = false;
        } else {
            setActionStatus('warn', 'Disconnected.');
        }
        updateButtons();
    }

    async function startReading() {
        while (state.port && state.port.readable && state.readLoopActive) {
            try {
                state.reader = state.port.readable.getReader();
                while (true) {
                    const { value, done } = await state.reader.read();
                    if (done) break;
                    if (value && value.length) {
                        appendLog(`RX ${toHex(value)}`);
                        appendRxBuffer(value);
                        consumeChannelFramesFromBuffer();
                    }
                }
            } catch (error) {
                appendLog(`Read loop stopped: ${error.message}`);
                if (state.saveInProgress) {
                    setActionStatus('warn', 'Radio rebooting after save. Wait a few seconds, then reconnect.');
                } else {
                    setActionStatus('error', `Read error: ${error.message}`);
                }
                break;
            } finally {
                if (state.reader) {
                    state.reader.releaseLock();
                    state.reader = null;
                }
            }
        }
    }

    async function sendData(bytes) {
        if (!state.writer) {
            appendLog('No active connection.');
            return;
        }
        await state.writer.write(bytes);
        appendLog(`TX ${toHex(bytes)}`);
    }

    function getNumericField(value, fallback, min, max) {
        const parsed = Number(value);
        if (Number.isNaN(parsed)) return fallback;
        return Math.max(min, Math.min(max, Math.round(parsed)));
    }

    function buildChannelConfigFrame(channelIndex, row) {
        const inputIndex = Math.max(0, inputOptions.indexOf(String(row.input || '').trim()));
        const reverseFlag = row.reverse ? 1 : 0;
        const scale = getNumericField(row.scale, 100, 1, 100);
        const offset = getNumericField(row.offset, 0, -100, 100);
        const frame = new Uint8Array(8);
        frame[0] = 0x01;
        frame[1] = channelIndex & 0xFF;
        frame[2] = inputIndex & 0xFF;
        frame[3] = reverseFlag;
        frame[4] = scale & 0xFF;
        frame[5] = (offset + 100) & 0xFF;
        frame[6] = 0x00;
        frame[7] = 0x00;
        return frame;
    }

    function buildBindUidFrame() {
        const frame = new Uint8Array(8);
        frame[0] = 0x22;
        const bindAvailable = canUseBindPhrase();
        const bindEnabled = bindAvailable && ui.bindPhraseSwitch && ui.bindPhraseSwitch.checked;
        const bindText = ui.bindPhraseInput ? ui.bindPhraseInput.value.trim() : '';
        if (bindEnabled && bindText.length >= 6) {
            const uidBytes = uidBytesFromText(bindText);
            for (let i = 0; i < 6; i += 1) frame[i + 1] = uidBytes[i] & 0xFF;
        } else {
            for (let i = 1; i <= 6; i += 1) frame[i] = 0x00;
        }
        frame[7] = 0x00;
        return frame;
    }

    function buildModuleSwitchFrame() {
        const frame = new Uint8Array(8);
        frame[0] = 0x05;
        if (ui.internalRadioSwitch && ui.internalRadioSwitch.checked) {
            // Internal module: protocol id follows the selected option index (ELRS/FrSky list).
            frame[1] = Math.max(0, ui.internalProtocol ? ui.internalProtocol.selectedIndex : 0) & 0xFF;
            frame[2] = 0x00; // rocker mode not exposed in web UI
            frame[3] = 0x02;
        } else {
            // External module: project original uses 0x01 for SX1280-based units.
            frame[1] = 0x01;
            frame[2] = 0x00; // rocker mode not exposed in web UI
            frame[3] = 0x02;
        }
        return frame;
    }

    async function saveAndReboot() {
        if (!state.writer) {
            appendLog('Connect to a COM port before Save and reboot.');
            setActionStatus('warn', 'Connect to a COM port before Save and reboot.');
            return;
        }
        state.saveInProgress = true;
        setActionStatus('saving', 'Saving settings... Do not disconnect the cable.');
        updateButtons();

        for (let i = 0; i < state.mixConfig.length; i += 1) {
            await sendData(buildChannelConfigFrame(i, state.mixConfig[i]));
        }
        appendLog('Channel configuration sent (CH1-CH10).');

        await sendData(buildBindUidFrame());
        appendLog('Bind UID command sent.');

        await sendData(buildModuleSwitchFrame());
        appendLog('Module/protocol switch command sent. The radio should save/reboot now.');
        setActionStatus('saving', 'Commands sent. Radio is rebooting, connection may drop temporarily.');
        window.setTimeout(() => {
            if (state.saveInProgress) {
                state.saveInProgress = false;
                setActionStatus('warn', 'If the link dropped, click Link to reconnect.');
                updateButtons();
            }
        }, 6000);
    }

    function parseSendInput() {
        const raw = ui.sendBox.value;
        const ending = ui.lineEnding.value.replace('\\r', '\r').replace('\\n', '\n');
        if (ui.sendMode.value === 'hex') {
            const cleaned = raw.replace(/[^0-9a-fA-F]/g, '');
            if (!cleaned || cleaned.length % 2 !== 0) throw new Error('Hex mode expects full byte pairs.');
            const bytes = new Uint8Array(cleaned.length / 2);
            for (let i = 0; i < cleaned.length; i += 2) bytes[i / 2] = parseInt(cleaned.slice(i, i + 2), 16);
            return bytes;
        }
        return new TextEncoder().encode(raw + ending);
    }

    function toHex(bytes) {
        return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join(' ');
    }

    function x25Crc(bytes, seed) {
        let crc = typeof seed === 'number' ? seed : 0xFFFF;
        for (const byte of bytes) {
            let tmp = byte ^ (crc & 0xFF);
            tmp = (tmp ^ (tmp << 4)) & 0xFF;
            crc = ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xFFFF;
        }
        return crc;
    }

    function buildMavlinkHeartbeat() {
        const payload = new Uint8Array([0x00, 0x01]);
        const seq = state.mavSeq++ & 0xFF;
        const header = new Uint8Array([0xFE, payload.length, seq, 0x00, 0x00, 0x01]);
        const frame = new Uint8Array(header.length + payload.length + 2);
        frame.set(header, 0);
        frame.set(payload, header.length);
        let crc = x25Crc(frame.slice(1, header.length + payload.length));
        crc = x25Crc(new Uint8Array([196]), crc);
        frame[header.length + payload.length] = crc & 0xFF;
        frame[header.length + payload.length + 1] = (crc >> 8) & 0xFF;
        return frame;
    }

    async function sendHeartbeat() {
        await sendData(buildMavlinkHeartbeat());
    }

    function startHeartbeat() {
        if (state.heartbeatTimer) return;
        sendHeartbeat().catch((error) => appendLog(`Heartbeat send failed: ${error.message}`));
        state.heartbeatTimer = window.setInterval(() => {
            sendHeartbeat().catch((error) => appendLog(`Heartbeat send failed: ${error.message}`));
        }, 1000);
        updateButtons();
    }

    function stopHeartbeat() {
        if (state.heartbeatTimer) {
            window.clearInterval(state.heartbeatTimer);
            state.heartbeatTimer = null;
        }
        updateButtons();
    }

    function bindEvents() {
        ui.requestPortButton.addEventListener('click', requestPort);
        ui.connectChip.addEventListener('click', () => (state.writer ? disconnect() : connect()));
        ui.sendButton.addEventListener('click', async () => {
            try {
                await sendData(parseSendInput());
            } catch (error) {
                appendLog(`Send failed: ${error.message}`);
            }
        });
        ui.heartbeatButton.addEventListener('click', startHeartbeat);
        ui.stopHeartbeatButton.addEventListener('click', stopHeartbeat);
        ui.clearLogButton.addEventListener('click', () => { ui.log.textContent = ''; });
        ui.refreshButton.addEventListener('click', () => { updateMixBars(); appendLog('MIXS view refreshed.'); });
        ui.saveButton.addEventListener('click', async () => {
            try {
                await saveAndReboot();
            } catch (error) {
                appendLog(`Save and reboot failed: ${error.message}`);
            }
        });
        if (ui.internalRadioSwitch) ui.internalRadioSwitch.addEventListener('change', updateBindPhraseUI);
        if (ui.internalProtocol) ui.internalProtocol.addEventListener('change', updateBindPhraseUI);
        if (ui.bindPhraseSwitch) ui.bindPhraseSwitch.addEventListener('change', updateBindPhraseUI);
        if (ui.bindPhraseInput) ui.bindPhraseInput.addEventListener('input', updateBindPhraseUI);
        ui.navItems.forEach((item) => item.addEventListener('click', () => setActiveTab(item.dataset.tab)));
        ui.tabLinks.forEach((link) => link.addEventListener('click', () => setActiveTab(link.dataset.tabTarget)));
        ui.mixTableBody.addEventListener('change', (event) => {
            const target = event.target;
            const index = Number(target.dataset.index);
            const field = target.dataset.field;
            if (Number.isNaN(index) || !field) return;
            state.mixConfig[index][field] = target.type === 'checkbox' ? target.checked : target.value;
        });
    }

    async function restorePairedPorts() {
        if (!navigator.serial) return;
        try {
            const ports = await navigator.serial.getPorts();
            if (ports.length > 0) {
                state.port = ports[0];
                ui.portState.textContent = describePort(state.port.getInfo());
                appendLog(`Previously authorized port restored: ${describePort(state.port.getInfo())}`);
            } else {
                appendLog('No previously authorized ports. Click Select COM to choose one.');
            }
        } catch (error) {
            appendLog(`Could not restore paired ports: ${error.message}`);
        }
        updateButtons();
    }

    function handleSerialDisconnect(event) {
        if (!event || !event.target || !state.port || event.target !== state.port) return;
        appendLog('Serial device disconnected by system.');
        state.port = null;
        state.writer = null;
        state.readLoopActive = false;
        setConnectionState('Disconnected');
        if (state.saveInProgress) {
            setActionStatus('warn', 'Radio rebooted and disconnected. Reconnect to continue.');
            state.saveInProgress = false;
        } else {
            setActionStatus('error', 'Serial device disconnected.');
        }
        updateButtons();
    }

    function init() {
        renderMixBars();
        renderMixTable();
        updateMixBars();
        if (ui.internalRadioSwitch) ui.internalRadioSwitch.checked = true;
        if (ui.bindPhraseSwitch) ui.bindPhraseSwitch.checked = getStoredBool('USE_BIND_PHRASE', false);
        if (ui.bindPhraseInput) ui.bindPhraseInput.value = getStoredText('BIND_PHRASE', 'custom bind phrase');
        updateBindPhraseUI();
        bindEvents();
        updateButtons();
        setActionStatus('warn', 'Connect radio and click Save and reboot to apply settings.');
        if (!('serial' in navigator)) {
            setSupportState('error', 'Web Serial is not available in this browser');
            setConnectionState('Unsupported');
            appendLog('Use Chrome or Edge on localhost.');
            setActionStatus('error', 'Web Serial unsupported in this browser.');
            return;
        }
        setSupportState('connected', 'Web Serial is available');
        appendLog('Web Serial ready. Choose a COM port and connect.');
        navigator.serial.addEventListener('disconnect', handleSerialDisconnect);
        restorePairedPorts();
    }

    window.addEventListener('beforeunload', () => stopHeartbeat());
    init();
})();
