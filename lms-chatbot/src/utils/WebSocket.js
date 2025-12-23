let socket;
let callbacks = {};
let messageQueue = [];
let reconnectInterval = 3000;
let reconnectAttempts = 0;
let maxReconnectAttempts = 3;
let currentFromNo = null;
let currentToNo = null;
let isReconnecting = false;
let onConnectCallback = null;
let reconnectTimeoutId = null;
let hasGivenUp = false;
let manualDisconnect = false;
let heartbeatInterval = null;
let heartbeatTimeout = null;
let missedHeartbeats = 0;
let isOnline = navigator.onLine;

// Helper function to emit connection status changes
function emitConnectionStatusChange(status) {
  if (callbacks['connectionStatusChange']) {
    callbacks['connectionStatusChange'].forEach((cb) => cb({
      status,
      ...getConnectionState()
    }));
  }
}

export function connectWebSocket(from_no, to_no = "", onConnect) {
  // Check if we've given up
  if (hasGivenUp) {
    console.warn(
      "⛔ WebSocket has given up. Call resetConnection() to try again."
    );
    return Promise.reject(new Error("Connection attempts exhausted"));
  }

  currentFromNo = from_no;
  currentToNo = to_no;
  onConnectCallback = onConnect;

  // Clear any pending reconnection timeout
  if (reconnectTimeoutId) {
    clearTimeout(reconnectTimeoutId);
    reconnectTimeoutId = null;
  }

  // Close existing connection
  if (socket && socket.readyState === WebSocket.OPEN) {
    console.log("🔄 Closing existing WebSocket connection");
    socket.close(1000, "Reconnecting with new parameters");
    socket = null;
  }

  if (socket && socket.readyState === WebSocket.CLOSING) {
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        connectWebSocket(from_no, to_no, onConnect).then(resolve).catch(reject);
      }, 100);
    });
  }

  return new Promise((resolve, reject) => {
    console.log("🔌 Connecting WebSocket...", { from_no, to_no });

    const wsUrl = `wss://pkqvk1zye7.execute-api.us-east-1.amazonaws.com/prod?from_no=${encodeURIComponent(
      from_no
    )}&to_no=${encodeURIComponent(to_no)}`;

    //pkqvk1zye7.execute-api.us-east-1.amazonaws.com/prod --dev
    //z6ayjy9ehg.execute-api.us-east-1.amazonaws.com/prod --prod

    try {
      socket = new WebSocket(wsUrl);

      const connectionTimeout = setTimeout(() => {
        if (socket.readyState !== WebSocket.OPEN) {
          console.error("❌ WebSocket connection timeout");
          socket.close();
          if (onConnect) onConnect(false);
          reject(new Error("Connection timeout"));
        }
      }, 10000);

      socket.onopen = () => {
        clearTimeout(connectionTimeout);
        console.log("✅ WebSocket connected:", { from_no, to_no });
        reconnectAttempts = 0;
        isReconnecting = false;
        missedHeartbeats = 0;

        // Start heartbeat monitoring
        startHeartbeat();

        // Flush queued messages
        while (messageQueue.length > 0) {
          socket.send(messageQueue.shift());
        }

        if (onConnect) onConnect(true);

        // Emit connection status event
        emitConnectionStatusChange('connected');

        // Auto-fetch messages
        if (from_no && to_no) {
          fetchMessages(from_no, to_no);
        }

        resolve();
      };

      socket.onerror = (err) => {
        clearTimeout(connectionTimeout);
        console.error("❌ WebSocket error", err);
        emitConnectionStatusChange('error');
        if (onConnect) onConnect(false);
        reject(err);
      };

      socket.onclose = (event) => {
        clearTimeout(connectionTimeout);
        stopHeartbeat();
        console.warn("⚠️ WebSocket closed:", {
          code: event.code,
          reason: event.reason,
          wasClean: event.wasClean,
          manualDisconnect,
        });
        if (manualDisconnect) {
          console.log("🛑 Manual disconnect — skipping reconnect");
          manualDisconnect = false; // reset for future
          emitConnectionStatusChange('disconnected');
          return;
        }
        if (onConnect) onConnect(false);
        emitConnectionStatusChange('disconnected');

        // Only reconnect if not normal closure and haven't exceeded attempts
        if (
          event.code !== 1000 &&
          reconnectAttempts < maxReconnectAttempts &&
          !hasGivenUp &&
          isOnline
        ) {
          emitConnectionStatusChange('reconnecting');
          attemptReconnect();
        } else if (reconnectAttempts >= maxReconnectAttempts) {
          console.error("❌ Max reconnection attempts reached. Giving up.");
          hasGivenUp = true;
          messageQueue = [];
          emitConnectionStatusChange('failed');
        }
      };

      socket.onmessage = (event) => {
        try {
          // Reset heartbeat on any message received
          missedHeartbeats = 0;

          const data = JSON.parse(event.data);
          const eventName = data.event || data.action || data.type;
          const payload = data.data || data.payload || data;

          // Handle pong response
          if (eventName === 'pong') {
            console.log('💓 Heartbeat acknowledged');
            return;
          }

          if (eventName && callbacks[eventName]) {
            callbacks[eventName].forEach((cb) => cb(payload));
          } else {
            console.log("🟨 Unhandled event:", eventName, payload);
          }
        } catch (err) {
          console.error("❌ Failed to parse message:", event.data, err);
        }
      };
    } catch (err) {
      console.error("❌ Failed to create WebSocket:", err);
      if (onConnect) onConnect(false);
      reject(err);
    }
  });
}

// Heartbeat mechanism to detect dead connections
function startHeartbeat() {
  stopHeartbeat(); // Clear any existing heartbeat

  // Send ping every 30 seconds
  heartbeatInterval = setInterval(() => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      missedHeartbeats++;

      if (missedHeartbeats >= 3) {
        console.error('❌ Connection appears dead (missed 3 heartbeats). Reconnecting...');
        stopHeartbeat();
        socket.close(4000, 'Heartbeat timeout');
        return;
      }

      // Send ping
      safeSend({ action: 'ping' });
      console.log('💓 Heartbeat sent');
    }
  }, 30000); // 30 seconds
}

function stopHeartbeat() {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  if (heartbeatTimeout) {
    clearTimeout(heartbeatTimeout);
    heartbeatTimeout = null;
  }
  missedHeartbeats = 0;
}

// Network status monitoring
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    console.log('🌐 Network back online');
    isOnline = true;

    // Attempt to reconnect if we have connection details
    if (currentFromNo && hasGivenUp) {
      console.log('🔄 Auto-reconnecting after network restore...');
      resetConnection();
      connectWebSocket(currentFromNo, currentToNo, onConnectCallback)
        .then(() => console.log('✅ Reconnected successfully'))
        .catch(err => console.error('❌ Auto-reconnect failed:', err));
    } else if (currentFromNo && (!socket || socket.readyState !== WebSocket.OPEN)) {
      attemptReconnect();
    }
  });

  window.addEventListener('offline', () => {
    console.log('📵 Network offline');
    isOnline = false;
    stopHeartbeat();
  });
}

function attemptReconnect() {
  if (isReconnecting || hasGivenUp) {
    return;
  }

  isReconnecting = true;
  reconnectAttempts++;

  const delay = Math.min(
    reconnectInterval * Math.pow(1.5, reconnectAttempts - 1),
    30000
  );
  console.log(
    `🔄 Reconnecting ${reconnectAttempts}/${maxReconnectAttempts} in ${delay}ms...`
  );

  reconnectTimeoutId = setTimeout(() => {
    if (socket) {
      socket.close();
      socket = null;
    }

    connectWebSocket(currentFromNo, currentToNo, onConnectCallback)
      .then(() => {
        console.log("✅ Reconnection successful");
        isReconnecting = false;
        reconnectAttempts = 0;
        hasGivenUp = false;
      })
      .catch((err) => {
        console.error("❌ Reconnection failed:", err);
        isReconnecting = false;

        if (reconnectAttempts >= maxReconnectAttempts) {
          console.error("❌ Giving up on reconnection");
          hasGivenUp = true;
          messageQueue = [];
        }
      });
  }, delay);
}

export function safeSend(payload) {
  const msg = JSON.stringify(payload);
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(msg);
    return true;
  } else {
    console.log("⏳ Socket not ready, queuing:", payload);
    messageQueue.push(msg);
    return false;
  }
}

export function sendMessage(
  from_no,
  to_no,
  body,
  twilio = true,
  mode = "lead"
) {
  const payload = {
    action: "sendMessage",
    from_no,
    to_no,
    body,
    twilio,
    mode,
  };
  return safeSend(payload);
}

export function fetchMessages(from_no, to_no) {
  if (!from_no || !to_no) return false;
  return safeSend({
    action: "fetchMessages",
    from_no,
    to_no,
  });
}

export function fetchConversations(from_no, to_no = "") {
  safeSend({
    action: "fetchConversations",
    from_no,
    to_no,
  });
}

export function onEvent(event, callback) {
  if (callback === null) {
    delete callbacks[event];
    return;
  }
  if (!callbacks[event]) callbacks[event] = [];
  callbacks[event].push(callback);
}

export function disconnect() {
  if (socket) {
    console.log("🔌 Closing WebSocket manually...");
    manualDisconnect = true;
    try {
      socket.close(1000, "Manual disconnect");
    } catch (err) {
      console.error("❌ Error closing socket:", err);
    }
    socket = null;
  }

  if (reconnectTimeoutId) {
    clearTimeout(reconnectTimeoutId);
    reconnectTimeoutId = null;
  }

  stopHeartbeat();
  messageQueue = [];
  reconnectAttempts = 0;
  isReconnecting = false;
  currentFromNo = null;
  currentToNo = null;
  onConnectCallback = null;
  hasGivenUp = false;

  console.log("✅ WebSocket disconnected");
}

// NEW: Reset connection state to allow reconnection after giving up
export function resetConnection() {
  console.log("🔄 Resetting connection state...");

  if (reconnectTimeoutId) {
    clearTimeout(reconnectTimeoutId);
    reconnectTimeoutId = null;
  }

  stopHeartbeat();

  if (socket) {
    try {
      socket.close(1000, "Connection reset");
    } catch (err) {
      console.error("❌ Error closing socket during reset:", err);
    }
    socket = null;
  }

  reconnectAttempts = 0;
  isReconnecting = false;
  hasGivenUp = false;
  messageQueue = [];

  console.log("✅ Connection reset complete");
}

// NEW: Check if connection has given up
export function hasConnectionGivenUp() {
  return hasGivenUp;
}

export function getSocket() {
  return socket;
}

export function getConnectionState() {
  return {
    connected: socket?.readyState === WebSocket.OPEN,
    readyState: socket?.readyState,
    queuedMessages: messageQueue.length,
    reconnectAttempts,
    maxReconnectAttempts,
    isReconnecting,
    hasGivenUp,
    currentFromNo,
    currentToNo,
    isOnline,
    missedHeartbeats,
    heartbeatActive: heartbeatInterval !== null,
  };
}
export function offEvent(event, callback) {
  if (!callbacks[event]) return;

  if (!callback) {
    // remove all listeners for this event
    delete callbacks[event];
  } else {
    // remove specific listener
    callbacks[event] = callbacks[event].filter((cb) => cb !== callback);
    if (callbacks[event].length === 0) delete callbacks[event];
  }
}
