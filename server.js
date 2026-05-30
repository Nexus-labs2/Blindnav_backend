const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');
const axios = require('axios');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(cors());
app.use(express.json());

// Store connected clients and latest GPS data
let clients = new Set();
let latestGPSData = null;
let deviceStatus = {
  gpsConnected: false,
  obstacleDetected: false,
  distance: null,
  satellites: 0,
  lastSeen: null
};

// Broadcast to all connected dashboard clients
function broadcast(data) {
  const msg = JSON.stringify(data);
  clients.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(msg);
    }
  });
}

// WebSocket connection handler
wss.on('connection', (ws, req) => {
  const isESP32 = req.url === '/esp32';
  const isDashboard = req.url === '/dashboard';

  console.log(`New connection: ${isESP32 ? 'ESP32' : 'Dashboard'}`);

  if (isDashboard) {
    clients.add(ws);
    // Send current status immediately
    ws.send(JSON.stringify({ type: 'status', data: deviceStatus }));
    if (latestGPSData) {
      ws.send(JSON.stringify({ type: 'gps', data: latestGPSData }));
    }
  }

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());

      if (isESP32) {
        // Handle data from ESP32 device
        switch (msg.type) {
          case 'gps':
            latestGPSData = { ...msg.data, timestamp: Date.now() };
            deviceStatus.gpsConnected = true;
            deviceStatus.satellites = msg.data.satellites || 0;
            deviceStatus.lastSeen = Date.now();
            broadcast({ type: 'gps', data: latestGPSData });
            break;

          case 'obstacle':
            deviceStatus.obstacleDetected = msg.detected;
            deviceStatus.distance = msg.distance;
            broadcast({ type: 'obstacle', detected: msg.detected, distance: msg.distance });
            break;

          case 'status':
            deviceStatus = { ...deviceStatus, ...msg.data };
            broadcast({ type: 'status', data: deviceStatus });
            break;
        }
      }
    } catch (e) {
      console.error('Parse error:', e.message);
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    if (isESP32) {
      deviceStatus.gpsConnected = false;
      broadcast({ type: 'status', data: deviceStatus });
      console.log('ESP32 disconnected');
    }
  });
});

// REST API Routes

// Receive GPS data via HTTP POST (fallback for ESP32)
app.post('/api/gps', (req, res) => {
  const { lat, lng, speed, course, satellites, hdop } = req.body;

  if (!lat || !lng) {
    return res.status(400).json({ error: 'lat and lng required' });
  }

  latestGPSData = { lat, lng, speed, course, satellites, hdop, timestamp: Date.now() };
  deviceStatus.gpsConnected = true;
  deviceStatus.satellites = satellites || 0;
  deviceStatus.lastSeen = Date.now();

  broadcast({ type: 'gps', data: latestGPSData });
  res.json({ success: true });
});

// Receive obstacle data via HTTP POST (fallback for ESP32)
app.post('/api/obstacle', (req, res) => {
  const { detected, distance } = req.body;
  deviceStatus.obstacleDetected = detected;
  deviceStatus.distance = distance;
  broadcast({ type: 'obstacle', detected, distance });
  res.json({ success: true });
});

// Get current device status
app.get('/api/status', (req, res) => {
  res.json({ status: deviceStatus, gps: latestGPSData });
});

// Search for places using OpenStreetMap Nominatim
app.get('/api/search', async (req, res) => {
  const { q, lat, lng } = req.query;
  if (!q) return res.status(400).json({ error: 'Query required' });

  try {
    const params = {
      q,
      format: 'json',
      limit: 5,
      addressdetails: 1,
    };

    if (lat && lng) {
      params.viewbox = `${parseFloat(lng) - 0.1},${parseFloat(lat) + 0.1},${parseFloat(lng) + 0.1},${parseFloat(lat) - 0.1}`;
      params.bounded = 0;
    }

    const response = await axios.get('https://nominatim.openstreetmap.org/search', {
      params,
      headers: { 'User-Agent': 'BlindNav/1.0' }
    });

    const results = response.data.map(p => ({
      id: p.place_id,
      name: p.display_name.split(',')[0],
      fullName: p.display_name,
      lat: parseFloat(p.lat),
      lng: parseFloat(p.lon),
      type: p.type,
      category: p.class
    }));

    res.json({ results });
  } catch (err) {
    console.error('Search error:', err.message);
    res.status(500).json({ error: 'Search failed' });
  }
});

// Get routing directions using OSRM
app.get('/api/route', async (req, res) => {
  const { fromLat, fromLng, toLat, toLng } = req.query;

  if (!fromLat || !fromLng || !toLat || !toLng) {
    return res.status(400).json({ error: 'All coordinates required' });
  }

  try {
    const url = `https://router.project-osrm.org/route/v1/walking/${fromLng},${fromLat};${toLng},${toLat}?overview=full&geometries=geojson&steps=true&annotations=true`;
    const response = await axios.get(url);

    if (response.data.code !== 'Ok') {
      return res.status(400).json({ error: 'No route found' });
    }

    const route = response.data.routes[0];
    const steps = route.legs[0].steps.map(step => ({
      instruction: step.maneuver.type,
      modifier: step.maneuver.modifier,
      distance: step.distance,
      duration: step.duration,
      name: step.name,
      location: step.maneuver.location
    }));

    res.json({
      distance: route.distance,
      duration: route.duration,
      geometry: route.geometry,
      steps
    });
  } catch (err) {
    console.error('Route error:', err.message);
    res.status(500).json({ error: 'Routing failed' });
  }
});

// Nearby POI search
app.get('/api/nearby', async (req, res) => {
  const { lat, lng, type } = req.query;
  if (!lat || !lng || !type) return res.status(400).json({ error: 'lat, lng, type required' });

  const typeMap = {
    'petrol pump': 'fuel',
    'hospital': 'hospital',
    'pharmacy': 'pharmacy',
    'police': 'police',
    'restaurant': 'restaurant',
    'bank': 'bank',
    'atm': 'atm',
    'bus stop': 'bus_stop',
    'school': 'school'
  };

  const osmType = typeMap[type.toLowerCase()] || type;

  try {
    const query = `[out:json][timeout:25];
      node["amenity"="${osmType}"](around:2000,${lat},${lng});
      out body 5;`;

    const response = await axios.post('https://overpass-api.de/api/interpreter', query, {
      headers: { 'Content-Type': 'text/plain' }
    });

    const results = (response.data.elements || []).map(el => ({
      id: el.id,
      name: el.tags?.name || osmType,
      lat: el.lat,
      lng: el.lon,
      type: osmType,
      tags: el.tags
    }));

    res.json({ results });
  } catch (err) {
    console.error('Nearby error:', err.message);
    res.status(500).json({ error: 'Nearby search failed' });
  }
});

// Process voice command
app.post('/api/voice-command', async (req, res) => {
  const { command, lat, lng } = req.body;
  if (!command) return res.status(400).json({ error: 'Command required' });

  const cmd = command.toLowerCase().trim();
  let response = { action: 'unknown', message: 'Command not recognized' };

  // Parse navigation commands
  const nearestMatch = cmd.match(/(?:find|show|map|navigate to|go to|take me to)?\s*(?:nearest|nearby|closest)?\s*(.+)/i);
  const navigateMatch = cmd.match(/(?:navigate to|go to|take me to|directions to)\s+(.+)/i);

  if (cmd.includes('where am i') || cmd.includes('my location') || cmd.includes('current location')) {
    response = { action: 'show_location', message: 'Showing your current location' };
  } else if (cmd.includes('obstacle') || cmd.includes('what is ahead') || cmd.includes('distance')) {
    response = { action: 'obstacle_info', message: 'Checking obstacle sensor' };
  } else if (cmd.includes('stop navigation') || cmd.includes('cancel route') || cmd.includes('stop')) {
    response = { action: 'stop_navigation', message: 'Navigation stopped' };
  } else if (navigateMatch) {
    const destination = navigateMatch[1].trim();
    response = { action: 'navigate', destination, message: `Searching for ${destination}` };
  } else if (cmd.includes('nearest') || cmd.includes('nearby') || cmd.includes('closest')) {
    const placeTypes = ['petrol pump', 'hospital', 'pharmacy', 'police', 'restaurant', 'bank', 'atm', 'bus stop', 'school'];
    const foundType = placeTypes.find(t => cmd.includes(t));
    if (foundType) {
      response = { action: 'find_nearby', placeType: foundType, message: `Finding nearest ${foundType}` };
    } else if (nearestMatch) {
      response = { action: 'navigate', destination: nearestMatch[1], message: `Searching for ${nearestMatch[1]}` };
    }
  } else if (nearestMatch && nearestMatch[1].length > 2) {
    response = { action: 'navigate', destination: nearestMatch[1], message: `Searching for ${nearestMatch[1]}` };
  }

  res.json(response);
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`BlindNav Server running on port ${PORT}`);
});
