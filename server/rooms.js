const { Room } = require("colyseus");
const { Schema, MapSchema, type, ArraySchema } = require("@colyseus/schema");
const fs = require("node:fs/promises");
const Player = require("./player");
const { weapon } = Player;
const { vector } = Player;

let gameData = null;

const maps = {
  containers: {
    boxesSrc: "containersBoxes.json",
  },
  maze: {
    boxesSrc: "MazeBoxes.json",
  }
}

let delta;


// =====================================================================
//  إعدادات الحركة والتصادم
// =====================================================================
const MOVE = {
  speed: 8,              // سرعة اللاعب الأفقية (متر/ثانية)
  gravity: -16,          // قوة الجاذبية (متر/ثانية²)
  terminalVelocity: 40,  // أقصى سرعة سقوط (متر/ثانية)
  maxDt: 0.1,            // أقصى زمن إطار (ثانية) حتى لا يقفز اللاعب عند تأخر السيرفر
  maxStep: 0.15,         // أقصى مسافة في الخطوة الفرعية الواحدة (لمنع الاختراق)
  maxSteps: 16,          // أقصى عدد خطوات فرعية في الإطار الواحد
  maxIterations: 6,      // عدد محاولات دفع اللاعب خارج الأجسام في كل خطوة
  skin: 0.001,           // فراغ صغير يُترك بين اللاعب والجسم بعد الدفع
  eps: 1e-6,             // أقل تداخل يُعتبر تصادماً
  stepUp: 0.35,          // أقصى ارتفاع عتبة/درجة يصعدها اللاعب تلقائياً (متر)
  snapDown: 0.4,         // أقصى مسافة "لصق بالأرض" عند النزول على منحدر أو درجة (متر)
  walkableNy: 0.65,      // أقل قيمة لـ normal.y ليُعتبر السطح قابلاً للمشي (≈ منحدر 49° كحد أقصى)
  minHorizontal: 0.3,    // أقل مركبة أفقية للـ normal لاعتبار السطح جداراً
  voidY: -50,            // أسفل هذا الارتفاع يُعاد اللاعب إلى نقطة ظهوره
  obbTolerance: 0.02     // سماحية فحص صحة بيانات الدوران (انظر buildCollider)
};

// يجب أن تطابق أبعاد getBounds() في player.js (نصف العرض والارتفاع والعمق)
const PLAYER_HALF = { x: 0.4, y: 0.95, z: 0.3 };

// ---------------------------------------------------------------------
//  معلومات التلامس بين صندوق اللاعب و collider (SAT):
//   lift : أقل رفع للأعلى يفصل اللاعب عن الجسم عبر سطح قابل للمشي (أرضية/منحدر/درجة)
//   down : أقل خفض للأسفل (سقف)
//   hs   : أقل دفع أفقي يفصلهما، بالاتجاه (hx, hz)  (جدار)
// ---------------------------------------------------------------------
const _ct = { lift: Infinity, down: Infinity, hs: Infinity, hx: 0, hz: 0 };

function contactInfo(c, px, py, pz, ex, ey, ez) {
  if (px + ex <= c.minX || px - ex >= c.maxX ||
      py + ey <= c.minY || py - ey >= c.maxY ||
      pz + ez <= c.minZ || pz - ez >= c.maxZ) return false;

  const dx = px - c.cx, dy = py - c.cy, dz = pz - c.cz;
  const a = c.axes;
  let lift = Infinity, down = Infinity, hs = Infinity, hx = 0, hz = 0;

  for (let i = 0; i < a.length; i += 4) {
    const lx = a[i], ly = a[i + 1], lz = a[i + 2];
    const rA = ex * Math.abs(lx) + ey * Math.abs(ly) + ez * Math.abs(lz);
    const dist = dx * lx + dy * ly + dz * lz;
    const overlap = rA + a[i + 3] - Math.abs(dist);
    if (overlap <= MOVE.eps) return false;       // محور فاصل => لا تلامس

    const s = dist < 0 ? -1 : 1;                 // نوجّه الاتجاه من الجسم نحو اللاعب
    const nx = lx * s, ny = ly * s, nz = lz * s;

    if (ny >= MOVE.walkableNy) {
      const t = overlap / ny;
      if (t < lift) lift = t;
    } else if (ny <= -MOVE.walkableNy) {
      const t = overlap / -ny;
      if (t < down) down = t;
    }

    const hl = Math.hypot(nx, nz);
    if (hl >= MOVE.minHorizontal) {
      const t = overlap / hl;
      if (t < hs) { hs = t; hx = nx / hl; hz = nz / hl; }
    }
  }

  _ct.lift = lift; _ct.down = down; _ct.hs = hs; _ct.hx = hx; _ct.hz = hz;
  return true;
}

// ---------------------------------------------------------------------
//  تحويل صندوق من ملف JSON إلى "collider" جاهز للفحص السريع
//  - الصناديق المحاذية للمحاور تُعامل كـ AABB.
//  - الصناديق المائلة تُعامل كـ OBB (صندوق مدوّر) باستخدام center و halfSize و quaternion.
// ---------------------------------------------------------------------
function axesFromRaw(raw) {
  const q = raw.quaternion;
  if (Array.isArray(q) && q.length === 4) {
    let x = Number(q[0]), y = Number(q[1]), z = Number(q[2]), w = Number(q[3]);
    const n = Math.hypot(x, y, z, w);
    if (n > 1e-9 && Number.isFinite(n)) {
      x /= n; y /= n; z /= n; w /= n;
      return [
        [1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w)],
        [2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w)],
        [2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y)]
      ];
    }
  }
  const e = raw.rotation && raw.rotation.elements;
  if (Array.isArray(e) && e.length === 9) {
    // مصفوفة بترتيب الأعمدة (column-major) كما في Three.js
    return [[e[0], e[1], e[2]], [e[3], e[4], e[5]], [e[6], e[7], e[8]]];
  }
  return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
}

function finishCollider(raw, cx, cy, cz, ext, obb) {
  // ext = نصف أبعاد الصندوق في العالم (AABB محيط). obb = { u, half } أو null إذا كان محاذياً للمحاور
  const axes = [];
  const addAxis = (ax, ay, az, u, half) => {
    const len = Math.hypot(ax, ay, az);
    if (len < 1e-4) return; // محور منعدم (متوازيان)
    ax /= len; ay /= len; az /= len;
    const dot = (v) => Math.abs(v[0] * ax + v[1] * ay + v[2] * az);
    const rB = half[0] * dot(u[0]) + half[1] * dot(u[1]) + half[2] * dot(u[2]);
    axes.push(ax, ay, az, rB);
  };

  if (!obb) {
    const W = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    addAxis(1, 0, 0, W, ext); addAxis(0, 1, 0, W, ext); addAxis(0, 0, 1, W, ext);
  } else {
    const W = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const { u, half } = obb;
    for (const a of W) addAxis(a[0], a[1], a[2], u, half);
    for (const a of u) addAxis(a[0], a[1], a[2], u, half);
    for (const a of W) {
      for (const b of u) {
        addAxis(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0], u, half);
      }
    }
  }

  return {
    name: raw.name,
    raw,
    cx, cy, cz,
    minX: cx - ext[0], maxX: cx + ext[0],
    minY: cy - ext[1], maxY: cy + ext[1],
    minZ: cz - ext[2], maxZ: cz + ext[2],
    axes,
    rotated: !!obb
  };
}

function buildCollider(raw) {
  if (!raw || !raw.min || !raw.max) return null;
  const mn = raw.min, mx = raw.max;

  // صندوق AABB من min/max (يُستخدم كاحتياط)
  const fallback = () => finishCollider(
    raw,
    (mn.x + mx.x) / 2, (mn.y + mx.y) / 2, (mn.z + mx.z) / 2,
    [(mx.x - mn.x) / 2, (mx.y - mn.y) / 2, (mx.z - mn.z) / 2],
    null
  );

  if (!raw.center || !raw.halfSize) return fallback();

  const c = raw.center, h = raw.halfSize;
  const half = [Number(h.x), Number(h.y), Number(h.z)];
  if (half.some((v) => !Number.isFinite(v))) return fallback();

  const u = axesFromRaw(raw);
  const ext = [0, 1, 2].map((i) => Math.abs(u[0][i]) * half[0] + Math.abs(u[1][i]) * half[1] + Math.abs(u[2][i]) * half[2]);

  // فحص صحة: الـ AABB المحيط بالصندوق المدوّر يجب أن يقع داخل min/max المحفوظين في الملف
  const tol = MOVE.obbTolerance;
  const consistent =
    c.x - ext[0] >= mn.x - tol && c.x + ext[0] <= mx.x + tol &&
    c.y - ext[1] >= mn.y - tol && c.y + ext[1] <= mx.y + tol &&
    c.z - ext[2] >= mn.z - tol && c.z + ext[2] <= mx.z + tol;
  if (!consistent) {
    console.warn("[collision] box data mismatch, using min/max instead:", raw.name);
    return fallback();
  }

  // هل كل محور من محاور الصندوق ينطبق على محور من محاور العالم؟
  const aligned = u.every((a) => a.some((v) => Math.abs(v) > 0.9999));
  if (aligned) return finishCollider(raw, c.x, c.y, c.z, ext, null);

  return finishCollider(raw, c.x, c.y, c.z, ext, { u, half });
}

function makeBoxData(name, center, halfSize, quaternion = [0, 0, 0, 1]) {
  const u = axesFromRaw({ quaternion });
  const h = [halfSize.x, halfSize.y, halfSize.z];
  const ext = [0, 1, 2].map((i) => Math.abs(u[0][i]) * h[0] + Math.abs(u[1][i]) * h[1] + Math.abs(u[2][i]) * h[2]);
  return {
    name, center, halfSize, quaternion,
    min: { x: center.x - ext[0], y: center.y - ext[1], z: center.z - ext[2] },
    max: { x: center.x + ext[0], y: center.y + ext[1], z: center.z + ext[2] }
  };
}

function quatY(deg) {
  const r = (deg * Math.PI) / 180 / 2;
  return [0, Math.sin(r), 0, Math.cos(r)];
}

// ---------------------------------------------------------------------
//  فحص تداخل صندوق اللاعب (AABB) مع collider بطريقة SAT
//  يُرجع true ويملأ _hit بأقل عمق تداخل واتجاه الدفع (من الجسم نحو اللاعب)
// ---------------------------------------------------------------------
const _hit = { depth: 0, nx: 0, ny: 0, nz: 0 };

function penetration(c, px, py, pz, ex, ey, ez) {
  // فحص سريع أولاً بالـ AABB المحيط
  if (px + ex <= c.minX || px - ex >= c.maxX ||
      py + ey <= c.minY || py - ey >= c.maxY ||
      pz + ez <= c.minZ || pz - ez >= c.maxZ) return false;

  const dx = px - c.cx, dy = py - c.cy, dz = pz - c.cz;
  const a = c.axes;
  let best = Infinity, bx = 0, by = 0, bz = 0;

  for (let i = 0; i < a.length; i += 4) {
    const lx = a[i], ly = a[i + 1], lz = a[i + 2];
    const rA = ex * Math.abs(lx) + ey * Math.abs(ly) + ez * Math.abs(lz);
    const dist = dx * lx + dy * ly + dz * lz;
    const overlap = rA + a[i + 3] - Math.abs(dist);
    if (overlap <= MOVE.eps) return false; // يوجد محور فاصل => لا تصادم
    if (overlap < best) {
      best = overlap;
      const s = dist < 0 ? -1 : 1;
      bx = lx * s; by = ly * s; bz = lz * s;
    }
  }

  _hit.depth = best; _hit.nx = bx; _hit.ny = by; _hit.nz = bz;
  return true;
}

function segmentHitsAABB(x0, y0, z0, x1, y1, z1, min, max, r) {
  const o = [x0, y0, z0], d = [x1 - x0, y1 - y0, z1 - z0];
  const lo = [min.x - r, min.y - r, min.z - r];
  const hi = [max.x + r, max.y + r, max.z + r];
  let tmin = 0, tmax = 1;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-9) {
      if (o[i] < lo[i] || o[i] > hi[i]) return false;
    } else {
      let t1 = (lo[i] - o[i]) / d[i], t2 = (hi[i] - o[i]) / d[i];
      if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
      tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
      if (tmin > tmax) return false;
    }
  }
  return true;
}


//dir.clone().multiplyScalar(speed);

class createBullet extends Schema {
  constructor(dir, speed, life, bullet, dmg, owner, origin, atktype, id) {
        super();

        this.id = id;
        this.velocity = new vector(dir.x, dir.y, dir.z).clone().multi(speed);
        this.life = life;
        this.distance = 0;
        this.maxDistance = bullet.range || 30;
        this.damage = dmg || 15;
        this.owner = owner;
        this.type = bullet.name;
        this.isRemoving = false;
        this.position = new vector(origin.x, origin.y, origin.z);
        this.atktype = atktype;
        /*this.x = origin.x;
        this.y = origin.y;
        this.z = origin.z;*/
  }

  getBounds() {
      let bounds = {};

      bounds.min = {
        x: this.position.x - 0.30/2,
        y: this.position.y - 0.30/2,
        z: this.position.z - 0.30/2
      }

      bounds.max = {
        x: this.position.x + 0.30/2,
        y: this.position.y + 0.30/2,
        z: this.position.z + 0.30/2
      }
      
      return bounds;
  }
}

type("string")(createBullet.prototype, "id");
type(vector)(createBullet.prototype, "velocity");
type("number")(createBullet.prototype, "life");
type("number")(createBullet.prototype, "distance");
type("number")(createBullet.prototype, "maxDistance");
type("number")(createBullet.prototype, "damage");
type("string")(createBullet.prototype, "owner");
type("string")(createBullet.prototype, "type");
type("boolean")(createBullet.prototype, "isRemoving");
type(vector)(createBullet.prototype, "position");


class Drop extends Schema {
  constructor(data) {
    super();
    
    this.id = data.id;
    this.type = data.type;
    this.aerial = data.aerial;
    this.weapon = data.weapon;
    this.position = new vector(data.position.x, data.position.y, data.position.z);
    this.touchedGround = false;
    this.interactable = false;
    this.unlockProgress = 0;
    this.owner = data.owner || "SYSTEM";
  }

  getBounds() {
    let bounds = {};
    let size = this.type === "weapon" ? 1 : 1.5;

    bounds.min = {
      x: this.position.x - size/2,
      y: this.position.y - size/2,
      z: this.position.z - size/2
    }

    bounds.max = {
      x: this.position.x + size/2,
      y: this.position.y + size/2,
      z: this.position.z + size/2
    }
    
    return bounds;
  }
}

class GameState extends Schema {

    constructor(){
        super();

        this.mode = "FFA";
        this.map = "maze";
        this.players = new MapSchema();
        this.maxPlayers = 8;
        this.gameReady = false;
        this.gameStarted = false;
        this.gameEnded = false;
        this.time = 200;
        this.ms = 1000;
        this.startingTime = 0;
        this.bullets = new ArraySchema();
        this.drops = new ArraySchema();
        this.winner = null;
        this.mapSize = 15;
    }

}


type({ map: Player })(GameState.prototype, "players");
type("number")(GameState.prototype, "maxPlayers");
type("boolean")(GameState.prototype, "gameStarted");
type("number")(GameState.prototype, "time");
type("boolean")(GameState.prototype, "gameEnded");
type("number")(GameState.prototype, "startingTime");
type(Player)(GameState.prototype, "winner");
type([createBullet])(GameState.prototype, "bullets");
type([Drop])(GameState.prototype, "drops");


class classicRoom extends Room {

    async onCreate(){

        this.setState(new GameState());
        this.setMetadata({
          mode:"classicFFA",
          maxPlayers: 8
        });
        this.spawnPositions = [];
        this.collisionBoxes = [];
        this.colliders = [];
        this.setCollisionBoxes();
        if (gameData === null) {
          let res = await fs.readFile(`./GameData.json`, "utf8");
          gameData = JSON.parse(res);
        }
        console.log("Room started");

        this.onMessage("selection", (client, data)=>{
          const player = this.state.players.get(client.sessionId);
          if (!player) return;

        //  if (this.state.gameStarted) {
            
        //  }
         // else {

          let c = gameData.characters[data.char] ? data.char : "";
          player.char = c;
          player.maxHealth = c.health;
          player.maxPower = c.maxPower;
          player.weapons.main = new weapon(gameData.weapons[gameData.characters[data.char].main_weapon]);
          player.weapons.sec = new weapon(gameData.weapons[data.weapon.name]);
         // }
        });

        this.onMessage("switchWeapon", (client, data) => {
          const player = this.state.players.get(client.sessionId);
          if (!player) return;

          if (data.to === "main") {
            player.equiped = "main";
          }
          else if (data.to === "sec") {
            player.equiped = "sec";
          }
        });

        this.onMessage("move", (client, data)=>{

          const player = this.state.players.get(client.sessionId);
          if (!player) return;

          // تحقق من المدخلات: أرقام صالحة فقط وضمن [-1, 1] (يمنع غش السرعة)
          const x = Number(data && data.x);
          const z = Number(data && data.z);
          player.inputX = Number.isFinite(x) ? Math.max(-1, Math.min(1, x)) : 0;
          player.inputZ = Number.isFinite(z) ? Math.max(-1, Math.min(1, z)) : 0;

        });

        this.onMessage("fire", (client, data)=>{
            const player = this.state.players.get(
        client.sessionId
    );
            if (!player) return;


            let weapon = player.weapons[player.equiped];
            let allowed = true;

            if (weapon.ammo <= 0) {
              player.reload();
              allowed = false;
            }

            if (player.reloading) {
              allowed = false;
            }

            if (player.lastFire/1000 <= 1/weapon.fire_rate) {
              player.lastFire = 0;
              allowed = false;
              return;
            }

            if (allowed === true) {

            weapon.ammo -= 1;

            const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
// "l4x8k2m9p" (حوالي 9-10 أحرف)
            
            let damage = data.atktype === 'atk' ? weapon.damage : weapon.damage2;
            let bullet = data.atktype === 'atk' ? gameData.bullet[weapon.bullet] : gameData.bullet[weapon.bullet2];
            let speed = bullet.speed;
            let dir = data.dir;
            let origin = {
              x: player.position.x,
              y: player.position.y + 1.2,
              z: player.position.z
            }

            

            let bulletData = new createBullet(dir, speed, 2.0, bullet, damage, player.id, origin, data.atktype, id)

          

            this.state.bullets.push(bulletData)
            }
        });

        this.onMessage("jump", (client) => {
          const player = this.state.players.get(client.sessionId);
          if (player && player.grounded) { player.velY = 8; player.grounded = false; }
        });

        this.onMessage("startInteract", (client) => {
          const player = this.state.players.get(client.sessionId);
          let nearest = null
          for (let i = this.state.drops.length - 1; i >= 0; i--) {
            let drop = this.state.drops[i];
            if (drop.position.distanceTo(player.position) <= 6) {
              if (nearest === null) {
                nearest = drop;
              }
              else if (drop.position.distanceTo(player.position) < nearest.position.distanceTo(player.position)) {
                nearest = drop;
              }
            }
          }
          if (nearest === null) return;
          if (nearest.touchedGround && nearest.interactable === false) {
            player.interactionInterval = setInterval(() => {
              nearest.unlockProgress += nearest.type === "weapon" ? 100 : 50;
              if (nearest.unlockProgress >= 1000) {
                clearInterval(player.interactionInterval);
              }
            }, 100);
          }
          else if (nearest.interactable && player.interactionInterval === null) {
            player.interactionInterval = setInterval(() => {
              player.interactionProgress += 100;
              if (player.interactionProgress >= 500) {
                this.changeWeapon(player, nearest.weapon);
                player.interactionProgress = 0;
              }
            }, 100)
          }
        });

        this.onMessage("endInteract", (client) => {
          const player = this.state.players.get(client.sessionId);

          clearInterval(player.interactionInterval);
          player.interactionProgress = 0;
        });

        // Game Loop \\
        this.setSimulationInterval((deltaTime)=>{

           if (this.state.gameEnded === true) return;
           delta = deltaTime;
           this.state.ms -= delta;
           if (this.state.ms <= 0) {
             this.state.time -= 1;
             this.state.ms = 1000;
           }

           // نحدّ زمن الإطار حتى لا يقفز اللاعب عند تأخر السيرفر
           const dt = Math.min(deltaTime / 1000, MOVE.maxDt);

           this.state.players.forEach((player)=>{
             this.movePlayer(player, dt);
             player.lastFire += deltaTime;

             // Checking win conditions \\
             if (player.points >= 25) {
               this.endMatch();
             }
           });

          if (this.state.gameEnded === false && this.state.time <= 0) {
            this.endMatch();
          }

           this.spawnPositions.forEach(s => {
             if (s.plr != null) s.lastSpawn += deltaTime/1000;
             if (s.lastSpawn > 3) {
               s.plr = null;
               s.lastSpawn = 0;
             }
           })

           // ======== Bullets ======== \\
           for (let i = this.state.bullets.length - 1; i >= 0; i--) {
             let b = this.state.bullets[i];
             
             // ====== Update positions ====== \\
             const prevX = b.position.x, prevY = b.position.y, prevZ = b.position.z;
             let consumed = false;

             b.position.add(b.velocity.clone().multi(deltaTime/1000));
             
             b.life -= deltaTime/1000;
             b.distance += b.velocity.clone().length() * (deltaTime/1000);

             this.state.players.forEach((player) => {
               if (consumed || b.owner === player.id || player.isDead) return;
              const box = player.getBounds();
              const hit = segmentHitsAABB(prevX, prevY, prevZ, b.position.x, b.position.y, b.position.z, box.min, box.max, 0.15);
              if (hit) {
                consumed = true;
                this.damage(player, b.damage, this.state.players.get(b.owner));
                b.life = 0;   // تُحذف الرصاصة بعد الإصابة بدل أن تكرّر الضرر كل إطار
              }
             });
        
             if (b.life <= 0 || b.position.isInfinity() || b.distance > b.maxDistance) {
               if (b.position.isInfinity()) console.log("==== IT WAS AN INFINITE ====");
               this.state.bullets.splice(i, 1)
               console.log("Removed a bullet")
             }
           }


           // ======== Drops ======== \\
           if (this.state.time === 350 || this.state.time === 280 || this.state.time === 200 || this.state.time === 120 || this.state.time === 60) {
             this.addDrop("weapon");
           }

          for (let i = this.state.drops.length - 1; i >= 0; i--) {
            let drop = this.state.drops[i];

            if (drop.touchedGround === false && drop.aerial) {
              drop.position.y -= 1 * delta/1000;
              if (this.checkCollision(drop.getBounds())) {
                drop.touchedGround = true;
                let halfSize = drop.type === "weapon" ? {x: 0.5, y: 0.5, z: 0.5} : {x: 0.75, y: 0.75, z: 0.75};
                this.addCollider(makeBoxData(drop.id, drop.position, halfSize));
              }
            }

            if (drop.unlockProgress >= 1000) {
              drop.interactable = true;
            }
          }
        });
    }

    onJoin(client){

        const player = new Player();

        player.name = `Player ${this.state.players.size}`;
        player.id = client.sessionId;
  
        this.state.players.set(
            client.sessionId,
            player
        );

        /*player.weapons.main = new weapon(weapons.electric_charger);
        player.weapons.sec = new weapon(weapons.thunderifle);
*/

        if (this.state.gameStarted === false) {
          if (this.state.players.size >= 1 && this.state.players.size <= this.state.maxPlayers) {
            this.startMatch();
            
          } else {
            
          }
        }


        console.log(
            "Player joined:",
            client.sessionId
        );

    }

    onLeave(client, code){

        this.state.players.delete(
            client.sessionId
        );

      console.warn("[Server] Client left:", {
        sessionId: client.sessionId,
        code,
        time: new Date().toISOString()
    });

        /*console.log(
            "Player left:",
            client.sessionId
        );*/

    }

    changeWeapon(player, weapon) {
      let oldWeapon = player.weapons.sec;
      
      player.weapons.sec = weapon;
    }

    damage(player, amount, byplr) {
      if (!player || !amount || !byplr) return;
      
      player.health -= amount;
      if (player.finalHit === "") {
        player.finalHit = byplr.id;
      }
      else {
        if (player.finalHit != byplr.id) {
          player.lastHit = player.finalHit;
          player.finalHit = byplr.id;
        }
      }
      
      if (player.health <= 0) this.kill(player, byplr)
    }

    kill(player, byplr) {
      player.isDead = true;
      if (byplr) {
      byplr.points += 10;
      byplr.kills += 1;
      }
      player.deaths += 1;

      let assistBy = this.state.players.get(player.lastHit);
      if (assistBy) {
        assistBy.ka += 1;
        assistBy.points += 5;
      }

      player.respawnTimer = 3;
      let i = setInterval(() => {
        if (player.respawnTimer <= 0) {
          this.respawn(player);
          clearInterval(i);
        }
        else {
          player.respawnTimer -= 1;
        }
      }, 1000)
    }

    respawn(player) {
      player.isDead = false;
      player.health = gameData.characters[player.char].health;
      player.power = player.maxPower;
      
      let spawn = this.getSafeSpawn(player);
      player.position.copy(spawn);
      spawn.plr = player.id;
      spawn.lastSpawn = 0;

      console.log("Respawned player", player.name, spawn)
    }

    getSafeSpawn(player) {
      let found = null;
      this.spawnPositions.forEach(spawn => {
        if (found != null) return;
        if (spawn.lastSpawn < 2) return;
        if (spawn.plr === null) {
          found = spawn;
        }
      })
      if (found === null) {
        let least = null;
        let leastPoint = null;
        
        this.spawnPositions.forEach(spawn => {
        if (found != null) return;
        if (least === null) {
          least = spawn.lastSpawn;
          leastPoint = spawn;
        }
        if (spawn.lastSpawn < least) {
          least = spawn.lastSpawn;
          leastPoint = spawn;
        }
        })

        found = leastPoint;
      }
      
      return found;
    }

    addDrop(type) {
      if (type === "weapon") {
        let x = Math.random() * this.state.mapSize;
        let z = Math.random() * this.state.mapSize;

        const position = new vector(x, 20, z);
        let weapon = null;

        let r = Math.random() * 100;
        let num = 0.0001;
        for (let w in gameData.drop_pool) {
          let selectedWeapon = gameData.drop_pool[w];
          num += selectedWeapon.chance;
          if (r <= num) {
            weapon = selectedWeapon;
          }
        }
        
        const drop = new Drop({
          id: Math.round(Math.random() * 10 ** 12).toString(36),
          type: "weapon",
          weapon: weapon,
          position: position,
          aerial: true
        })

        this.state.drops.push(drop);
      }
    }

    onDrop(client, code) {
    console.warn("[Server] Client dropped:", {
        sessionId: client.sessionId,
        code,
        time: new Date().toISOString()
    });
}

    setSpawnLocations() {
      this.spawnPositions = gameData.maps[this.state.map].spawnPositions[this.state.mode === "FFA" ? "FFA" : "teams"];

      this.spawnPlayers();
    }

    spawnPlayers() {
      let sid = 0;

      this.state.players.forEach((player)=>{
        let spawn = this.spawnPositions[sid];

        player.position.copy(spawn);
        player.lastPosition.copy(player.position);
      //  player.spawnPoint = spawnPoint;   // لإعادته إليها إن سقط خارج العالم
        player.velY = 0;
        player.grounded = false;
        sid++
      })
    }

    async setCollisionBoxes() {
        try {
          let res = await fs.readFile(`./${maps[this.state.map].boxesSrc}`, "utf8");
          let parsed = JSON.parse(res);
          this.collisionBoxes = Array.isArray(parsed) ? parsed : (parsed.boxes || []);
          this.colliders = this.collisionBoxes.map(buildCollider).filter(Boolean);
          const rotated = this.colliders.filter((c) => c.rotated).length;
          console.log(`[collision] loaded ${this.colliders.length} boxes (${rotated} rotated)`);
        } catch (err) {
          console.error("[collision] failed to load boxes:", err);
        }
    }

    // يدفع اللاعب خارج الأجسام المتداخلة معه:
    //  - سطح قابل للمشي (أرضية، منحدر، درجة ≤ maxLift): يُرفع اللاعب فوقه عمودياً (لا ينزلق عليه)
    //  - سقف: يُخفض
    //  - جدار (أو منحدر شديد): يُدفع أفقياً فيبقى انزلاقه المماسي فقط
    // يُرجع true عند النجاح. ويضبط this._supported / this._ceiling.
    resolvePosition(p, maxLift) {
      const ex = PLAYER_HALF.x, ey = PLAYER_HALF.y, ez = PLAYER_HALF.z;
      this._supported = false;
      this._ceiling = false;

      for (let iter = 0; iter <= MOVE.maxIterations; iter++) {
        let changed = false;

        for (const c of this.colliders) {
          if (!contactInfo(c, p.x, p.y, p.z, ex, ey, ez)) continue;

          const lift = _ct.lift, down = _ct.down, hs = _ct.hs;

          if (lift <= maxLift) {
            p.y += lift + MOVE.skin;
            this._supported = true;
          } else if (down < hs) {
            p.y -= down + MOVE.skin;
            this._ceiling = true;
          } else if (hs !== Infinity) {
            const push = hs + MOVE.skin;
            p.x += _ct.hx * push;
            p.z += _ct.hz * push;
          } else {
            continue; // لا مخرج معروف لهذا التلامس
          }
          changed = true;
        }

        if (!changed) return true;
      }
      return false;
    }

    movePlayer(player, dt) {
      if (player.isDead || player.respawning) return;

      // حالة الحركة الرأسية (غير متزامنة مع الكلاينت)
      if (player.velY === undefined) { player.velY = 0; player.grounded = false; }

      let ix = Number(player.inputX), iz = Number(player.inputZ);
      if (!Number.isFinite(ix)) ix = 0;
      if (!Number.isFinite(iz)) iz = 0;

      const len = Math.hypot(ix, iz);
      const moving = len >= 0.001;
      if (len > 1) { ix /= len; iz /= len; }      // الحركة القطرية بنفس سرعة المستقيمة

      // واقف على الأرض بدون أي حركة: لا حاجة لأي حساب
      if (!moving && player.grounded && player.velY === 0) return;

      const wasGrounded = !!player.grounded;

      const dx = moving ? ix * MOVE.speed * dt : 0;
      const dz = moving ? iz * MOVE.speed * dt : 0;

      // الجاذبية (تكامل شبه ضمني)
      let vy = player.velY + MOVE.gravity * dt;
      if (vy < -MOVE.terminalVelocity) vy = -MOVE.terminalVelocity;
      const dy = (player.velY + vy) * 0.5 * dt;

      // نقسم الحركة إلى خطوات صغيرة حتى لا يخترق اللاعب الأجسام الرقيقة
      const dist = Math.max(Math.hypot(dx, dz), Math.abs(dy));
      const steps = Math.max(1, Math.min(MOVE.maxSteps, Math.ceil(dist / MOVE.maxStep)));
      const sx = dx / steps, sy = dy / steps, sz = dz / steps;

      const pos = player.position;
      const p = { x: pos.x, y: pos.y, z: pos.z };

      let supported = false, hitCeiling = false;

      for (let i = 0; i < steps; i++) {
        const px = p.x, py = p.y, pz = p.z;
        p.x += sx; p.y += sy; p.z += sz;

        const maxLift = MOVE.stepUp + Math.max(0, -sy);
        if (!this.resolvePosition(p, maxLift)) {
          // تعذر الحل: نرجع لآخر موضع سليم ونتوقف
          p.x = px; p.y = py; p.z = pz;
          break;
        }
        supported = this._supported;               // الحالة في آخر خطوة
        if (this._ceiling) hitCeiling = true;
      }

      let grounded = supported;
      let newVy = vy;
      if (supported && newVy < 0) newVy = 0;       // هبوط على سطح
      if (hitCeiling && newVy > 0) newVy = 0;      // ارتطام الرأس بسقف

      // لصق بالأرض عند النزول على منحدر أو درجة بدل التقطّع في الهواء
      if (!grounded && wasGrounded && newVy <= 0) {
        const bx = p.x, by = p.y, bz = p.z;
        p.y -= MOVE.snapDown;
        if (this.resolvePosition(p, MOVE.snapDown + MOVE.skin * 2) && this._supported) {
          grounded = true;
          newVy = 0;
        } else {
          p.x = bx; p.y = by; p.z = bz;
        }
      }

      // سقط خارج العالم: نعيده إلى نقطة ظهوره
      if (p.y < MOVE.voidY) {
      ///  const sp = player.spawnPoint;
        /*if (sp) { p.x = sp.x; p.y = sp.y; p.z = sp.z; }
        else { p.y = MOVE.voidY; }*/
        this.kill(player)
        newVy = 0;
        grounded = false;
      }

      player.velY = newVy;
      player.grounded = grounded;

      // لا نكتب في الـ Schema إلا عند حدوث تغيير فعلي (يقلل بيانات الشبكة)
      let changed = false;
      if (Math.abs(p.x - pos.x) > 1e-6) { pos.x = p.x; changed = true; }
      if (Math.abs(p.y - pos.y) > 1e-6) { pos.y = p.y; changed = true; }
      if (Math.abs(p.z - pos.z) > 1e-6) { pos.z = p.z; changed = true; }
      if (changed) player.lastPosition.copy(pos);
    }

    // فحص تداخل صندوق (min/max) مع صناديق العالم. تُرجع أول صندوق متداخل.
    checkCollision(object, object2) {
      if (object2 === null || object2 === undefined) {
        const ex = (object.max.x - object.min.x) / 2;
        const ey = (object.max.y - object.min.y) / 2;
        const ez = (object.max.z - object.min.z) / 2;
        const px = object.min.x + ex, py = object.min.y + ey, pz = object.min.z + ez;
        for (const c of this.colliders) {
          if (penetration(c, px, py, pz, ex, ey, ez)) {
            return { boolean: true, object: c.raw };
          }
        }
        return { boolean: false, object: null };
      }

      const hit =
        object.min.x <= object2.max.x && object.max.x >= object2.min.x &&
        object.min.y <= object2.max.y && object.max.y >= object2.min.y &&
        object.min.z <= object2.max.z && object.max.z >= object2.min.z;
      return { boolean: hit, object: null };
    }

    shufflePlayers() {
      
    }

    createBot() {
      let bot = new Player();
      let botID = Math.round(Math.random() * 10 ** 12).toString(36);

      bot.char = "base";
      bot.maxHealth = gameData.characters[bot.char].health;
      bot.maxPower = bot.char.maxPower;
      bot.name = `bot_${this.state.players.size}`;
      bot.id = botID;
      bot.weapons.main = new weapon(gameData.weapons.electric_charger);
      bot.weapons.sec = new weapon(gameData.weapons.thunderifle);
  
      this.state.players.set(
        botID,
        bot
      );
      console.log("Created Bot", this.state.players.size)
    }

    addBots() {
      let remainingPlayers = 8 - this.state.players.size;

      for (let i = 1; i <= remainingPlayers; i++) {
        this.createBot();
      }
    }

    startMatch() {
      if (this.state.players.size < 8) {
        this.addBots();
      }
      let r = Math.random();
   //   this.state.map = r <= 0.5 ? "containers" : "maze";
      this.state.mapSize = this.state.map === "maze" ? 25 : 15;
      this.state.time = gameData.gameModes[this.state.mode].time;
      this.state.gameStarted = true;
      this.setSpawnLocations()

      this.broadcast("matchStatus", {
        gameStarted: true
      });
    }

    endMatch() {
      let winner = null;
      //let mvp = null;
      this.state.players.forEach(player => {
        if (player.points >= 25) {
          winner = player;
        }
      })

      this.state.winner = winner;
      this.state.gameEnded = true;
    }

    addCollider(raw) {
  const c = buildCollider(raw);
  if (!c) return null;
  this.collisionBoxes.push(raw);
  this.colliders.push(c);
  return c;            // احتفظ به إن أردت حذفه لاحقاً
}

removeCollider(c) {
  const i = this.colliders.indexOf(c);
  if (i !== -1) this.colliders.splice(i, 1);
  const j = this.collisionBoxes.indexOf(c.raw);
  if (j !== -1) this.collisionBoxes.splice(j, 1);
}
}





module.exports = classicRoom;