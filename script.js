document.addEventListener("DOMContentLoaded", function () {
  // --- QR code setup ---
  if (window.QRious) {
    new QRious({
      element: document.getElementById("qr"),
      value: "https://luma.com/8qoyacwb",
      size: 240,
      level: "H"
    });
  }

  // --- Canvas + context ---
  const frame  = document.querySelector(".frame");
  const canvas = document.getElementById("battlefield");
  const ctx    = canvas.getContext("2d");

  function resizeCanvas() {
    const rect = frame.getBoundingClientRect();
    const dpr  = window.devicePixelRatio || 1;

    canvas.width  = rect.width * dpr;
    canvas.height = rect.height * dpr;
    canvas.style.width  = rect.width + "px";
    canvas.style.height = rect.height + "px";

    // world units in CSS pixels
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  resizeCanvas();
  window.addEventListener("resize", resizeCanvas);

  // --- World state ---
  let agents          = []; // alive agents
  let projectiles     = [];
  let corpses         = [];
  let blizzardFlakes  = [];
  let barricades      = [];
  let nextBarricadeId = 1;

  let lastTime      = 0;
  let currentTimeMs = 0;

  let lastSpawnTime = 0;

  // Tuning knobs (single mode, Airtame-focused)
  const spawnInterval    = 3000; // ms
  const maxAgentsPerSide = 5;
  const groundOffset     = 70;   // bottom padding
  const gravity          = 420;  // original value

  // Battle / scoreboard / stats state
  let leftScore   = 0;
  let rightScore  = 0;
  let totalDeaths = 0;

  const battleKillTarget = 10; // first to 10 wins

  let battleActive      = true; // start with a battle
  let lastBattleEndTime = 0;    // timestamp when last battle ended
  let battleCooldownMs  = random(5 * 60 * 1000, 10 * 60 * 1000); // random 5–10 min

  // Blizzard slide state
  let blizzardSliding = false;
  let slideOffsetY    = 0;
  const slideSpeed    = 180; // px/s downward

  // Fixed frame-throttling (16 FPS)
  let lastFrameMs      = 0;
  const targetFps      = 16;
  const frameIntervalMs = 1000 / targetFps;

  function random(min, max) {
    return min + Math.random() * (max - min);
  }

  function getBarricadeById(id) {
    return barricades.find(b => b.id === id && !b._destroyed) || null;
  }

  // --- Agent spawning ---
  function spawnAgent(team) {
    const rect        = frame.getBoundingClientRect();
    const fieldTop    = rect.height * 0.25;
    const fieldBottom = rect.height - groundOffset;

    const radius = 10; // smaller snowmen
    let x;
    const y  = random(fieldTop, fieldBottom);
    const vy = random(-20, 20); // subtle vertical drift

    if (team === "left") {
      x = -20;
    } else {
      x = rect.width + 20;
    }

    const vx = team === "left" ? random(25, 45) : random(-45, -25);

    agents.push({
      team,
      x,
      y,
      vx,
      vy,
      radius,
      hp: 2,

      // movement mode: "free" | "buildingBarricade" | "behindBarricade"
      movement: "free",

      // reload / throwing state
      reloading: false,
      reloadTime: 0,
      reloadDuration: 0,
      windupDuration: 0,
      snowballSize: 0,
      restTimer: random(0.5, 2.0), // idle time before first reload

      // barricade state
      hasBuiltBarricade: false,
      barricadeId: null,
      buildTime: 0,
      buildDuration: 0
    });
  }

  // --- Snowballs (ballistic aim + inaccuracy, size effects & arc) ---
  function spawnSnowball(shooter, targetX, targetY, radius) {
    const minRadius = 4;
    const maxRadius = 9;

    // clamp radius
    const r = Math.max(minRadius, Math.min(maxRadius, radius));

    const dx    = targetX - shooter.x;
    const dyUp  = shooter.y - targetY; // "up" is positive here
    const absDx = Math.abs(dx);
    const signX = dx >= 0 ? 1 : -1;
    const g     = gravity;

    // choose a lob angle (in "up-positive" coordinates) ~35°–65°
    let theta = random(0.6, 1.13); // radians

    let v; // launch speed

    if (absDx < 20) {
      // super close target: simple medium lob
      v = 260;
    } else {
      const cos = Math.cos(theta);
      const tan = Math.tan(theta);

      // from ballistic equation:
      // Y = X tanθ - g X² / (2 v² cos²θ)
      // => v² = g X² / (2 cos²θ (X tanθ - Y))
      const denom = 2 * cos * cos * (absDx * tan - dyUp);

      if (denom <= 0) {
        // fallback if geometry is weird (target very high/low)
        v = 380;
      } else {
        const v2 = (g * absDx * absDx) / denom;
        v = Math.sqrt(Math.max(v2, 140 * 140));
      }
    }

    // scale by snowball size (bigger = stronger throw)
    const sizeFactor = (r - minRadius) / (maxRadius - minRadius); // 0 → 1
    v *= 1.0 + sizeFactor * 0.3;

    // perfect ballistic components in "up-positive" coords
    let vx   = signX * v * Math.cos(theta);
    let vyUp = v * Math.sin(theta);

    // convert to canvas coords (down is positive)
    let vy = -vyUp;

    // convert to polar in canvas space
    let speed       = Math.hypot(vx, vy);
    let angleCanvas = Math.atan2(vy, vx);

    // --- Introduce miss error ---
    // Random angular error: ~15°–35° in either direction
    const maxMiss       = 0.6;   // ~34°
    const minMiss       = 0.25;  // ~14°
    const missMagnitude = random(minMiss, maxMiss);
    const missSign      = Math.random() < 0.5 ? -1 : 1;
    angleCanvas += missSign * missMagnitude;

    // small speed jitter
    speed *= random(0.9, 1.1);

    vx = Math.cos(angleCanvas) * speed;
    vy = Math.sin(angleCanvas) * speed;

    projectiles.push({
      team: shooter.team,
      x: shooter.x,
      y: shooter.y - 8,
      vx,
      vy,
      radius: r
    });
  }

  // --- Blizzard & battle reset ---
  function spawnBlizzard() {
    blizzardFlakes = [];
    const rect  = frame.getBoundingClientRect();
    const count = 350;

    for (let i = 0; i < count; i++) {
      blizzardFlakes.push({
        x: random(0, rect.width),
        y: random(-rect.height, 0),
        vy: random(160, 320),
        size: random(2, 6)
      });
    }
    // NOTE: we no longer wipe the battlefield here.
  }

  function triggerBlizzard(nowMs) {
    spawnBlizzard();
    battleActive      = false;
    lastBattleEndTime = nowMs;
    battleCooldownMs  = random(5 * 60 * 1000, 10 * 60 * 1000);

    // start slide phase
    blizzardSliding = true;
    slideOffsetY    = 0;
  }

  function updateBlizzard(dt) {
    const rect = frame.getBoundingClientRect();
    for (const flake of blizzardFlakes) {
      flake.y += flake.vy * dt;
    }
    blizzardFlakes = blizzardFlakes.filter(f => f.y < rect.height + 20);
  }

  function drawBlizzard() {
    if (blizzardFlakes.length === 0) return;
    ctx.save();
    ctx.fillStyle = "rgba(248, 250, 252, 0.9)";
    for (const flake of blizzardFlakes) {
      ctx.beginPath();
      ctx.arc(flake.x, flake.y, flake.size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // --- Agents update (movement, reload logic, barricades) ---
  function updateAgents(dt) {
    if (!battleActive) return;

    const rect        = frame.getBoundingClientRect();
    const fieldTop    = rect.height * 0.25;
    const fieldBottom = rect.height - groundOffset;
    const throwRange  = rect.width * 0.6;

    // Limit by side
    const leftCount  = agents.filter(a => a.team === "left").length;
    const rightCount = agents.filter(a => a.team === "right").length;

    // Active barricades per team
    const leftBarricades  = barricades.filter(b => b.team === "left" && !b._destroyed).length;
    const rightBarricades = barricades.filter(b => b.team === "right" && !b._destroyed).length;

    // spawn new agents periodically if under max per side
    const now = performance.now();
    if (now - lastSpawnTime > spawnInterval) {
      if (leftCount < maxAgentsPerSide)  spawnAgent("left");
      if (rightCount < maxAgentsPerSide) spawnAgent("right");
      lastSpawnTime = now;
    }

    for (const a of agents) {
      // -------- Movement / barricade building ----------
      if (a.movement === "free") {
        // Move
        a.x += a.vx * dt;
        a.y += a.vy * dt;

        // Vertical bounds / bounce
        if (a.y < fieldTop) {
          a.y  = fieldTop;
          a.vy = Math.abs(a.vy);
        } else if (a.y > fieldBottom) {
          a.y  = fieldBottom;
          a.vy = -Math.abs(a.vy);
        }

        // Tiny horizontal jitter so paths aren't perfectly straight
        a.vx += random(-5, 5) * dt;
      } else if (a.movement === "buildingBarricade") {
        // Stay put but keep y in bounds
        if (a.y < fieldTop) a.y = fieldTop;
        if (a.y > fieldBottom) a.y = fieldBottom;

        // progress build
        a.buildTime += dt;
        if (a.buildTime >= a.buildDuration) {
          // Finished: place barricade
          const dir = a.team === "left" ? 1 : -1;
          const rad = a.radius * 1.1;
          const bx  = a.x + dir * (a.radius * 1.6);
          const by  = a.y;

          const newId = nextBarricadeId++;
          barricades.push({
            id: newId,
            team: a.team,
            x: bx,
            y: by,
            radius: rad,
            hp: 2,
            _destroyed: false
          });

          a.barricadeId = newId;
          a.movement    = "behindBarricade";
          a.buildTime   = 0;
          // reloading stays false; they'll resume normal throw logic from cover
        }
      } else if (a.movement === "behindBarricade") {
        // Stick mostly where they are; small vertical clamp
        if (a.y < fieldTop) a.y = fieldTop;
        if (a.y > fieldBottom) a.y = fieldBottom;
      }

      // -------- Combat AI (skip if building barricade) ----------
      const enemies = agents.filter(other => other.team !== a.team && !other._dead);
      if (a.movement === "buildingBarricade") {
        // no reloading while building; just keep going
        if (a.reloading) {
          a.reloading    = false;
          a.reloadTime   = 0;
          a.snowballSize = 0;
        }
        continue;
      }

      // If no enemies, just let reload timers tick / restTimer decay
      if (enemies.length === 0) {
        if (a.reloading) {
          a.reloadTime += dt;
        } else {
          a.restTimer = Math.max(0, a.restTimer - dt);
        }
        continue;
      }

      // Find nearest enemy
      let closest = null;
      let closestDist = Infinity;
      for (const e of enemies) {
        const dx = e.x - a.x;
        const dy = e.y - a.y;
        const dist = Math.hypot(dx, dy);
        if (dist < closestDist) {
          closest = e;
          closestDist = dist;
        }
      }

      // slow down a bit near the middle of the frame (only if free)
      const mid = rect.width / 2;
      const distanceToMid = Math.abs(a.x - mid);
      if (a.movement === "free" && distanceToMid < rect.width * 0.25) {
        a.vx *= 0.995; // gentle decel
      }

      // -------- Barricade decision (rare) ----------
      if (!a.hasBuiltBarricade && !a.reloading && a.movement === "free") {
        const teamBarrCount = a.team === "left" ? leftBarricades : rightBarricades;
        const maxTeamBarr   = 2;
        if (teamBarrCount < maxTeamBarr) {
          const buildRatePerSecond = 0.02; // ~2% chance per second
          if (Math.random() < buildRatePerSecond * dt) {
            // start building
            a.movement          = "buildingBarricade";
            a.hasBuiltBarricade = true;
            a.buildTime         = 0;
            a.buildDuration     = random(4.5, 6.0); // long pack time
            a.reloading         = false;
            a.reloadTime        = 0;
            a.snowballSize      = 0;
            a.restTimer         = random(1.0, 2.5); // after building, slight delay
            continue;
          }
        }
      }

      // -------- Reload / throw logic ----------
      const throwRangeSq = throwRange * throwRange;

      if (a.reloading) {
        a.reloadTime += dt;

        // total required time = pack + think
        const totalNeeded = a.reloadDuration + a.windupDuration;
        if (a.reloadTime >= totalNeeded) {
          // Done thinking, throw snowball
          let target = null;
          let bestDist = Infinity;
          for (const e of enemies) {
            const dx = e.x - a.x;
            const dy = e.y - a.y;
            const dist = Math.hypot(dx, dy);
            if (dist < bestDist) {
              bestDist = dist;
              target = e;
            }
          }

          if (target && (bestDist * bestDist) < throwRangeSq) {
            spawnSnowball(a, target.x, target.y, a.snowballSize);
          } else {
            // If no enemy in range anymore, lob it forward-ish
            const dir = a.team === "left" ? 1 : -1;
            spawnSnowball(a, a.x + dir * 150, a.y, a.snowballSize);
          }

          a.reloading    = false;
          a.reloadTime   = 0;
          a.snowballSize = 0;
          a.restTimer    = random(1.8, 3.5); // slower firing overall
        }
      } else {
        // Not currently reloading: tick rest time
        a.restTimer = Math.max(0, a.restTimer - dt);

        // Start reloading if enemy in range and rested
        if (closest && (closestDist * closestDist) < throwRangeSq && a.restTimer <= 0) {
          a.reloading       = true;
          a.reloadTime      = 0;
          a.reloadDuration  = random(1.5, 3.0); // making snowball
          a.windupDuration  = random(0.5, 1.0); // thinking delay
          a.snowballSize    = random(4, 9);     // varied size
        }
      }
    }

    // remove agents that wander far off screen
    agents = agents.filter(a => a.x > -120 && a.x < rect.width + 120);
  }

  // --- Projectiles update (barricades + real hits only) ---
  function updateProjectiles(dt) {
    const rect = frame.getBoundingClientRect();

    // motion + gravity
    for (const p of projectiles) {
      p.vy += gravity * dt;
      p.x  += p.vx * dt;
      p.y  += p.vy * dt;
    }

    // collisions with barricades (protecting their own team)
    for (const p of projectiles) {
      if (p._hit) continue;

      for (const b of barricades) {
        if (b._destroyed) continue;
        // barricade protects the team that owns it: block enemy projectiles
        if (b.team === p.team) continue;

        const dist = Math.hypot(p.x - b.x, p.y - b.y);
        if (dist < b.radius + p.radius) {
          b.hp -= 1;
          p._hit = true;
          if (b.hp <= 0) {
            b._destroyed = true;
            // any agents using this barricade lose cover but keep "hasBuiltBarricade"
            for (const a of agents) {
              if (a.barricadeId === b.id) {
                a.barricadeId = null;
                if (a.movement === "behindBarricade") {
                  a.movement = "free";
                }
              }
            }
          }
          break;
        }
      }
    }

    // collisions with agents
    for (const p of projectiles) {
      if (p._hit) continue;

      for (const a of agents) {
        if (a.team === p.team || a._dead) continue;

        // If agent has active barricade, they're invulnerable
        if (a.barricadeId != null) {
          const b = getBarricadeById(a.barricadeId);
          if (b && !b._destroyed) {
            continue; // behind intact cover
          }
        }

        const dist = Math.hypot(a.x - p.x, a.y - p.y);
        if (dist < a.radius + p.radius) {
          // hit!
          a.hp -= 1;
          p._hit = true;

          if (a.hp <= 0 && !a._dead) {
            // score for the shooter team
            if (p.team === "left") {
              leftScore++;
            } else if (p.team === "right") {
              rightScore++;
            }

            totalDeaths++;

            // turn into corpse with crumble animation
            corpses.push({
              x: a.x,
              y: a.y,
              baseRadius: a.radius,
              age: 0,          // seconds since death
              crumbled: false,
              team: a.team
            });
            a._dead = true;

            // Check victory condition
            if (battleActive &&
               (leftScore >= battleKillTarget || rightScore >= battleKillTarget)) {
              triggerBlizzard(performance.now());
            }
          }
        }
      }
    }

    agents      = agents.filter(a => !a._dead);
    projectiles = projectiles.filter(p =>
      !p._hit &&
      p.x > -50 &&
      p.x < rect.width + 50 &&
      p.y > -200 && // allow high arcs
      p.y < rect.height + 50
    );

    barricades = barricades.filter(b => !b._destroyed);
  }

  // --- Corpses (crumble animation, then debris) ---
  function updateCorpses(dt) {
    for (const c of corpses) {
      c.age += dt;
      if (c.age > 0.4) {
        c.crumbled = true;
      }
    }
  }

  function drawSnowman(x, y, baseRadius, alpha = 1.0, team = null, jiggle = false) {
    const bodyR = baseRadius;
    const headR = baseRadius * 0.6;
    const bodyY = y;
    const headY = y - bodyR - headR + 2;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle   = "white";
    ctx.strokeStyle = "rgba(148, 163, 184, 0.8)";
    ctx.lineWidth   = 1;

    // little jiggle while reloading or building
    let offsetY = 0;
    if (jiggle) {
      const t = currentTimeMs / 1000;
      offsetY = Math.sin(t * 12 + x * 0.15) * 2;
    }

    // body
    ctx.beginPath();
    ctx.arc(x, bodyY + offsetY, bodyR, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // head
    ctx.beginPath();
    ctx.arc(x, headY + offsetY, headR, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // hat (team-colored)
    const hatColor = team === "left"
      ? "#60a5fa"       // blue
      : team === "right"
        ? "#f97373"     // red
        : "#9ca3af";    // neutral / debris

    const brimWidth  = headR * 1.6;
    const brimHeight = headR * 0.25;
    const brimY      = headY - headR - 2 + offsetY;

    ctx.fillStyle = hatColor;

    // brim
    ctx.fillRect(x - brimWidth / 2, brimY, brimWidth, brimHeight);

    // top
    const topWidth  = headR * 1.0;
    const topHeight = headR * 0.9;
    const topY      = brimY - topHeight;
    ctx.fillRect(x - topWidth / 2, topY, topWidth, topHeight);

    ctx.restore();
  }

  function drawCrumblingSnowman(c) {
    const t     = Math.min(c.age / 0.4, 1);
    const baseR = c.baseRadius;

    const bodyR = baseR * (1 - 0.2 * t);
    const headR = baseR * 0.6 * (1 - 0.5 * t);

    const bodyY = c.y + t * 4;
    const headY = c.y - baseR - baseR * 0.6 + 2 + t * 12;
    const headOffsetX = (c.team === "left" ? 1 : -1) * t * 8;

    ctx.save();
    ctx.globalAlpha = 1.0 - t * 0.2;
    ctx.fillStyle   = "white";
    ctx.strokeStyle = "rgba(148, 163, 184, 0.8)";
    ctx.lineWidth   = 1;

    // body
    ctx.beginPath();
    ctx.arc(c.x, bodyY, bodyR, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // head
    ctx.beginPath();
    ctx.arc(c.x + headOffsetX, headY, headR, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // broken hat falling with the head
    const hatColor = c.team === "left"
      ? "#60a5fa"
      : c.team === "right"
        ? "#f97373"
        : "#9ca3af";

    const brimWidth  = headR * 1.5;
    const brimHeight = headR * 0.22;
    const brimY      = headY - headR - 2;

    ctx.fillStyle = hatColor;
    ctx.fillRect(c.x + headOffsetX - brimWidth / 2, brimY, brimWidth, brimHeight);

    ctx.restore();
  }

  function drawCorpseDebris(c) {
    const baseR   = c.baseRadius;
    const lowerR  = baseR * 0.9;
    const upperR  = baseR * 0.6;

    ctx.save();
    ctx.globalAlpha = 0.85;
    ctx.fillStyle   = "white";
    ctx.strokeStyle = "rgba(148, 163, 184, 0.6)";
    ctx.lineWidth   = 1;

    // lower lump
    ctx.beginPath();
    ctx.arc(c.x, c.y + 4, lowerR, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // upper broken lump slightly offset
    ctx.beginPath();
    ctx.arc(c.x + baseR * 0.3, c.y - baseR * 0.3, upperR, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // fallen hat fragment
    const hatColor = c.team === "left"
      ? "#60a5fa"
      : c.team === "right"
        ? "#f97373"
        : "#9ca3af";

    ctx.fillStyle = hatColor;
    ctx.beginPath();
    ctx.ellipse(c.x - baseR * 0.2, c.y - baseR * 0.1, baseR * 0.5, baseR * 0.2, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  function drawCorpses() {
    ctx.save();
    for (const c of corpses) {
      if (!c.crumbled && c.age < 0.4) {
        drawCrumblingSnowman(c);
      } else {
        drawCorpseDebris(c);
      }
    }
    ctx.restore();
  }

  function drawBarricades() {
    ctx.save();
    for (const b of barricades) {
      if (b._destroyed) continue;
      ctx.fillStyle   = "white";
      ctx.strokeStyle = "rgba(148, 163, 184, 0.85)";
      ctx.lineWidth   = 1.2;

      ctx.beginPath();
      ctx.ellipse(b.x, b.y + b.radius * 0.3, b.radius * 1.6, b.radius * 0.8, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawAgents() {
    for (const a of agents) {
      const tint = a.team === "left"
        ? "rgba(96, 165, 250, 0.35)"   // blue
        : "rgba(248, 113, 113, 0.35)"; // red

      const jiggle = a.reloading || a.movement === "buildingBarricade";
      drawSnowman(a.x, a.y, a.radius, 1.0, a.team, jiggle);

      // team tint halo on ground
      ctx.save();
      ctx.fillStyle = tint;
      ctx.beginPath();
      ctx.ellipse(a.x, a.y + a.radius * 0.7, a.radius * 1.4, a.radius * 0.4, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  function drawProjectiles() {
    ctx.save();
    for (const p of projectiles) {
      ctx.beginPath();
      ctx.fillStyle = "rgba(226, 232, 240, 0.95)";
      ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  function drawScoreboard() {
    if (!battleActive) return;

    const rect    = frame.getBoundingClientRect();
    const centerX = rect.width / 2;
    const y       = 10;

    const label = `Blue ${leftScore}  |  Red ${rightScore}`;

    ctx.save();
    ctx.font         = "14px system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    ctx.textAlign    = "center";
    ctx.textBaseline = "top";

    const textWidth  = ctx.measureText(label).width;
    const padX       = 12;
    const boxHeight  = 24;

    ctx.fillStyle = "rgba(15, 23, 42, 0.85)";
    ctx.fillRect(centerX - textWidth / 2 - padX, y, textWidth + padX * 2, boxHeight);

    ctx.fillStyle = "#bfdbfe"; // light blue text
    ctx.fillText(label, centerX, y + 4);

    ctx.restore();
  }

  function drawTotalDeaths() {
    const rect = frame.getBoundingClientRect();
    ctx.save();
    ctx.font         = "12px system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    ctx.textAlign    = "right";
    ctx.textBaseline = "bottom";
    ctx.fillStyle    = "rgba(148, 163, 184, 0.9)";
    ctx.fillText(String(totalDeaths), rect.width - 8, rect.height - 6);
    ctx.restore();
  }

  // --- Main loop ---
  function loop(timestamp) {
    // 16 FPS cap for everyone
    if (!lastFrameMs) lastFrameMs = timestamp;
    const deltaMs = timestamp - lastFrameMs;
    if (deltaMs < frameIntervalMs) {
      requestAnimationFrame(loop);
      return;
    }
    lastFrameMs = timestamp;

    if (!lastTime) lastTime = timestamp;
    const dt = (timestamp - lastTime) / 1000;
    lastTime      = timestamp;
    currentTimeMs = timestamp;

    const rect = frame.getBoundingClientRect();

    // update slide offset if in blizzard slide mode
    if (blizzardSliding) {
      slideOffsetY += slideSpeed * dt;
      // once the whole map has slid past the bottom, wipe battlefield
      if (slideOffsetY >= rect.height + 120) {
        agents          = [];
        projectiles     = [];
        corpses         = [];
        barricades      = [];
        blizzardSliding = false; // blizzard flakes keep falling until off-screen
      }
    }

    // Battle cooldown logic (starting the next battle)
    if (!battleActive) {
      // Once cooldown ended AND blizzard has visually ended (no flakes), start a new battle
      if ((timestamp - lastBattleEndTime) >= battleCooldownMs &&
          blizzardFlakes.length === 0 &&
          !blizzardSliding) {
        battleActive  = true;
        leftScore     = 0;
        rightScore    = 0;
        lastSpawnTime = performance.now();
      }
    }

    // Only update agents/projectiles/corpses if we're NOT sliding the whole map
    if (!blizzardSliding) {
      updateAgents(dt);
      updateProjectiles(dt);
      updateCorpses(dt);
    }
    updateBlizzard(dt);

    ctx.clearRect(0, 0, rect.width, rect.height);

    // draw battlefield, possibly with slide-down transform
    if (blizzardSliding) {
      ctx.save();
      ctx.translate(0, slideOffsetY);
      drawCorpses();
      drawBarricades();
      drawAgents();
      drawProjectiles();
      ctx.restore();
    } else {
      drawCorpses();
      drawBarricades();
      drawAgents();
      drawProjectiles();
    }

    // blizzard + UI overlays
    drawBlizzard();
    drawScoreboard();
    drawTotalDeaths();

    requestAnimationFrame(loop);
  }

  requestAnimationFrame(loop);
});
