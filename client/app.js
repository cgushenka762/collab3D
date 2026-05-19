/* =========================================================
   Collab3D — CLIENT (Three.js + WebSocket)
   =========================================================

/* =========================================================
   ІМПОРТИ
   ========================================================= */

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

/* =========================================================
   1) АДРЕСИ СЕРВЕРА
   ========================================================= */

//const WS_URL = "ws://localhost:8080";
//const WS_URL = "wss://collab3d.onrender.com/";
//const HTTP_BASE = "http://localhost:8080";

const HTTP_BASE = window.location.origin;

const WS_URL =
  window.location.protocol === "https:"
    ? `wss://${window.location.host}`
    : `ws://${window.location.host}`;

/* =========================================================
   2) WEBSOCKET
   ========================================================= */

let socket = null;
let wsReconnectTimer = null;
let wsReconnectAttempts = 0;
let healthCheckTimer = null;
let healthOk = true;
let healthCheckInFlight = false;
let syncState = "connecting";
let lastSyncAt = 0;
let syncIndicatorRoot = null;
let syncIndicatorDot = null;
let syncIndicatorLabel = null;
let syncIndicatorMeta = null;
let syncOfflineBanner = null;
let clientPingTimer = null;

/**
 * sendOperation()
 */
function sendOperation(op) {

  /**
   * Відправляє одну "операцію" на сервер по WebSocket.
   * Це єдина точка, де ми серіалізуємо дані в JSON і робимо socket.send().
   * Важливо: якщо socket ще не OPEN, функція нічого не робить — це захист від помилок при старті/перепідключенні.
   */
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    setSyncState(healthOk ? "reconnecting" : "offline");
    return false;
  }

  socket.send(JSON.stringify(op));
  return true;
}

/* =========================================================
   3) THREE.JS СЦЕНА
   ========================================================= */

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x202020);

const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 2000);
camera.position.set(5, 5, 8);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
document.body.appendChild(renderer.domElement);

renderer.domElement.style.touchAction = "none";
renderer.domElement.style.userSelect = "none";
renderer.domElement.setAttribute("draggable", "false");
renderer.domElement.addEventListener("contextmenu", (e) => e.preventDefault());

/* =========================================================
   3.1) OVERLAY AXIS VIEWPORT (правий верхній кут)
   ========================================================= */

const axisViewportEl = document.getElementById("axisViewport");
const axisRenderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
axisRenderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
axisRenderer.setClearAlpha(0);
axisRenderer.domElement.style.pointerEvents = "auto";
axisViewportEl.appendChild(axisRenderer.domElement);

const axisScene = new THREE.Scene();
const axisCamera = new THREE.PerspectiveCamera(40, 1, 0.1, 10);
axisCamera.position.set(0, 0, 3.6);

const axisWidgetRoot = new THREE.Group();
axisScene.add(axisWidgetRoot);
axisScene.add(new THREE.AmbientLight(0xffffff, 1.5));

const axisHelper = new THREE.AxesHelper(1.25);
axisWidgetRoot.add(axisHelper);

const axisRaycaster = new THREE.Raycaster();
const axisPointer = new THREE.Vector2();
const axisInteractivePoints = [];
const axisHitMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.001, depthWrite: false, depthTest: false, side: THREE.DoubleSide });
const axisWidgetState = { hovered: null, visible: true };
const axisCameraTween = {
  active: false,
  startTime: 0,
  duration: 320,
  startPosition: new THREE.Vector3(),
  endPosition: new THREE.Vector3(),
  startUp: new THREE.Vector3(0, 1, 0),
  endUp: new THREE.Vector3(0, 1, 0)
};

function createAxisLabelSprite(text, color) {
  const canvas = document.createElement("canvas");
  canvas.width = 80;
  canvas.height = 80;

  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.beginPath();
  ctx.arc(40, 40, 22, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(37, 37, 38, 0.95)";
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = color;
  ctx.stroke();
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 28px Segoe UI";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, 40, 41);

  const texture = new THREE.CanvasTexture(canvas);
  texture.needsUpdate = true;
  const material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false });
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(0.28, 0.28, 0.28);
  return sprite;
}

function createAxisEndpoint(label, direction, color, emphasis = 1) {
  const group = new THREE.Group();
  const normalizedDirection = direction.clone().normalize();
  const radius = 0.09 + emphasis * 0.014;

  const endpointGeometry = new THREE.SphereGeometry(radius, 22, 22);
  const endpointMaterial = new THREE.MeshStandardMaterial({ color, roughness: 0.25, metalness: 0.05 });
  const sphere = new THREE.Mesh(endpointGeometry, endpointMaterial);
  sphere.position.copy(normalizedDirection.clone().setLength(1.08));
  sphere.renderOrder = 2;
  sphere.userData.viewDirection = normalizedDirection.clone();
  sphere.userData.endpointGroup = group;
  sphere.userData.baseScale = 1;
  sphere.userData.hoverScale = 1.22;

  const hitSphere = new THREE.Mesh(new THREE.SphereGeometry(radius * 2.05, 18, 18), axisHitMaterial.clone());
  hitSphere.position.copy(sphere.position);
  hitSphere.userData.viewDirection = normalizedDirection.clone();
  hitSphere.userData.endpointGroup = group;
  hitSphere.userData.baseScale = 1;
  hitSphere.userData.hoverScale = 1.22;
  hitSphere.renderOrder = 0;

  const lineHit = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, 1.9, 16, 1, true), axisHitMaterial.clone());
  lineHit.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), normalizedDirection.clone());
  lineHit.position.copy(normalizedDirection.clone().setLength(0.78));
  lineHit.userData.viewDirection = normalizedDirection.clone();
  lineHit.userData.endpointGroup = group;
  lineHit.userData.baseScale = 1;
  lineHit.userData.hoverScale = 1.12;
  lineHit.renderOrder = 0;

  const labelSprite = createAxisLabelSprite(label, `#${new THREE.Color(color).getHexString()}`);
  labelSprite.position.copy(normalizedDirection.clone().setLength(1.5));
  labelSprite.renderOrder = 3;

  group.add(lineHit);
  group.add(sphere);
  group.add(hitSphere);
  group.add(labelSprite);
  axisWidgetRoot.add(group);
  axisInteractivePoints.push(lineHit, hitSphere, sphere);
}

createAxisEndpoint("X", new THREE.Vector3(1, 0, 0), 0xff3653, 1);
createAxisEndpoint("x", new THREE.Vector3(-1, 0, 0), 0x6c7784, 0.2);
createAxisEndpoint("Y", new THREE.Vector3(0, 1, 0), 0x8adb00, 1);
createAxisEndpoint("y", new THREE.Vector3(0, -1, 0), 0x6c7784, 0.2);
createAxisEndpoint("Z", new THREE.Vector3(0, 0, 1), 0x2c8fff, 1);
createAxisEndpoint("z", new THREE.Vector3(0, 0, -1), 0x6c7784, 0.2);

function resizeAxisViewport() {
  const rect = axisViewportEl.getBoundingClientRect();
  const w = Math.max(1, Math.floor(rect.width));
  const h = Math.max(1, Math.floor(rect.height));
  axisRenderer.setSize(w, h, false);
  axisCamera.aspect = w / h;
  axisCamera.updateProjectionMatrix();
}

function updateAxisViewportDock() {
  const collapsed = document.getElementById("rightPanel")?.classList.contains("is-collapsed");
  axisViewportEl.style.right = window.innerWidth <= 900 || collapsed ? "18px" : "432px";
}

function updateAxisViewportVisibility() {
  axisViewportEl.classList.toggle("is-hidden", !axisWidgetState.visible);
}

function setAxisPointerFromEvent(event) {
  const rect = axisViewportEl.getBoundingClientRect();
  axisPointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  axisPointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
}

function getAxisUpVector(direction) {
  const dir = direction.clone().normalize();
  if (Math.abs(dir.y) > 0.999) {
    return new THREE.Vector3(0, 0, dir.y > 0 ? -1 : 1);
  }
  return new THREE.Vector3(0, 1, 0);
}

function setAxisHoverTarget(target) {
  if (axisWidgetState.hovered === target) return;

  if (axisWidgetState.hovered?.userData?.endpointGroup) {
    axisWidgetState.hovered.userData.endpointGroup.scale.setScalar(axisWidgetState.hovered.userData.baseScale || 1);
  }

  axisWidgetState.hovered = target || null;

  if (axisWidgetState.hovered?.userData?.endpointGroup) {
    axisWidgetState.hovered.userData.endpointGroup.scale.setScalar(axisWidgetState.hovered.userData.hoverScale || 1.2);
  }

  axisViewportEl.style.cursor = axisWidgetState.hovered ? "pointer" : "default";
}

function pickAxisEndpoint(event) {
  if (!axisWidgetState.visible) return null;
  setAxisPointerFromEvent(event);
  axisRaycaster.setFromCamera(axisPointer, axisCamera);
  const hits = axisRaycaster.intersectObjects(axisInteractivePoints, false);
  return hits[0]?.object || null;
}

function animateCameraToAxis(direction) {
  const target = orbitControls.target.clone();
  const distance = Math.max(0.1, camera.position.distanceTo(target));
  axisCameraTween.active = true;
  axisCameraTween.startTime = performance.now();
  axisCameraTween.startPosition.copy(camera.position);
  axisCameraTween.endPosition.copy(target).add(direction.clone().normalize().multiplyScalar(distance));
  axisCameraTween.startUp.copy(camera.up);
  axisCameraTween.endUp.copy(getAxisUpVector(direction));
  orbitControls.enabled = false;
}

function updateAxisCameraTween(now) {
  if (!axisCameraTween.active) return;

  const t = Math.min(1, (now - axisCameraTween.startTime) / axisCameraTween.duration);
  const eased = 1 - Math.pow(1 - t, 3);

  camera.position.lerpVectors(axisCameraTween.startPosition, axisCameraTween.endPosition, eased);
  camera.up.lerpVectors(axisCameraTween.startUp, axisCameraTween.endUp, eased);
  camera.lookAt(orbitControls.target);

  if (t >= 1) {
    axisCameraTween.active = false;
    camera.position.copy(axisCameraTween.endPosition);
    camera.up.copy(axisCameraTween.endUp);
    camera.lookAt(orbitControls.target);
    if (!transformControls.dragging && !translateDragActive) {
      orbitControls.enabled = true;
    }
  }
}

axisViewportEl.addEventListener("pointermove", (event) => {
  setAxisHoverTarget(pickAxisEndpoint(event));
});

axisViewportEl.addEventListener("pointerleave", () => {
  setAxisHoverTarget(null);
});

axisViewportEl.addEventListener("click", (event) => {
  const picked = pickAxisEndpoint(event);
  if (!picked?.userData?.viewDirection) return;
  event.preventDefault();
  event.stopPropagation();
  animateCameraToAxis(picked.userData.viewDirection);
});

scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 1.0));
const dir = new THREE.DirectionalLight(0xffffff, 0.9);
dir.position.set(5, 10, 7);
scene.add(dir);

const gridHelper = new THREE.GridHelper(20, 20, 0x666666, 0x444444);
scene.add(gridHelper);
const worldAxesHelper = new THREE.AxesHelper(2);
scene.add(worldAxesHelper);

/* =========================================================
   4) ORBIT CONTROLS
   ========================================================= */

const orbitControls = new OrbitControls(camera, renderer.domElement);
orbitControls.enableDamping = true;

/* =========================================================
   5) ДАНІ СЦЕНИ + RAYCAST
   ========================================================= */

const objects = {};      // objId -> root Object3D (Mesh або Group placeholder)
let selectedObject = null;

const raycaster = new THREE.Raycaster();
const mouse = new THREE.Vector2();

/**
 * setMouseFromEvent()
 */
function setMouseFromEvent(event) {

  /**
   * Перетворює координати миші з пікселів (clientX/clientY) у нормалізовані координати NDC [-1..1].
   * Рахуємо відносно canvas, а не всього window, інакше при наявності панелей/оверлеїв raycast починає помилятися.
   */
  const rect = renderer.domElement.getBoundingClientRect();
  mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
}

/**
 * getSelectableRoot()
 */
function getSelectableRoot(obj) {

  /**
   * Після raycast ми часто потрапляємо не в root-об'єкт, а в дочірній Mesh (особливо в GLTF-моделей).
   * Ця функція "піднімається" вгору по parent, поки не знайде вузол з userData.id.
   * userData.id — це наш стабільний ідентифікатор об'єкта для колаборації (WS) і меню.
   */
  let cur = obj;
  while (cur && !cur.userData?.id) cur = cur.parent;
  return cur;
}

/* =========================================================
   6) TRANSFORM HELPERS
   ========================================================= */

/**
 * cloneTransformState()
 */
function cloneTransformState(obj) {

  /**
   * Знімає "знімок" трансформації об'єкта: position/rotation/scale.
   * Використовуємо це для Undo/Redo/commit трансформацій: зберігаємо BEFORE та AFTER.
   */
  return {
    position: { x: obj.position.x, y: obj.position.y, z: obj.position.z },
    rotation: { x: obj.rotation.x, y: obj.rotation.y, z: obj.rotation.z },
    scale: { x: obj.scale.x, y: obj.scale.y, z: obj.scale.z }
  };
}

/**
 * applyTransform()
 */
function applyTransform(obj, st) {

  /**
   * Застосовує position/rotation/scale до об'єкта.
   * Функція універсальна: працює і для примітивів, і для root Group GLTF-моделей.
   */
  if (!obj || !st) return;
  if (st.position) obj.position.set(st.position.x, st.position.y, st.position.z);
  if (st.rotation) obj.rotation.set(st.rotation.x, st.rotation.y, st.rotation.z);
  if (st.scale) obj.scale.set(st.scale.x, st.scale.y, st.scale.z);
}

/**
 * transformsDiffer()
 */
function transformsDiffer(a, b) {

  /**
   * Проста перевірка "чи змінилась трансформація" між BEFORE та AFTER.
   * Використовується перед відправкою commit-transform, щоб не слати зайві повідомлення, коли об'єкт фактично не рухався.
   */
  return JSON.stringify(a) !== JSON.stringify(b);
}

/* =========================================================
   7) TRANSFORMCONTROLS (rotate/scale) + анти-конфлікт з orbit
   ========================================================= */

const transformControls = new TransformControls(camera, renderer.domElement);
scene.add(transformControls);

// У Three.js версії r183 візуальна частина TransformControls повертається окремим helper.
// Без нього сам control може працювати, але gizmo не буде видно.
const transformControlsHelper = transformControls.getHelper();
scene.add(transformControlsHelper);

// трохи менший gizmo
transformControls.setSize(0.85);
transformControls.visible = false;
transformControlsHelper.visible = false;

// Режим: translate | rotate | scale
let currentMode = "translate";

const gizmoVisibilityByMode = {
  translate: true,
  rotate: true,
  scale: true
};

function isGizmoEnabledForMode(mode = currentMode) {
  return !!gizmoVisibilityByMode[mode];
}

// BEFORE/AFTER для commit rotate/scale
let pendingBeforeTransformControls = null;

// preview throttling
let lastPreviewSentAt = 0;
const PREVIEW_INTERVAL_MS = 40;

/**
 * updateTransformControlsForMode()
 */
function updateTransformControlsForMode() {

  /**
   * Керує видимістю/активністю gizmo (TransformControls) залежно від поточного режиму.
   * Робимо це максимально явно, щоб чекбокси і режими гарантовано відображались у сцені.
   */
  const gizmoEnabled = isGizmoEnabledForMode(currentMode);

  transformControls.setMode(currentMode);
  transformControls.showX = true;
  transformControls.showY = true;
  transformControls.showZ = true;

  if (!gizmoEnabled || !selectedObject) {
    transformControls.visible = false;
    transformControls.enabled = false;
    transformControlsHelper.visible = false;
    transformControls.detach();
    return;
  }

  if (transformControls.object !== selectedObject) {
    transformControls.attach(selectedObject);
  }

  transformControls.visible = true;
  transformControls.enabled = true;
  transformControlsHelper.visible = true;

  transformControls.updateMatrixWorld(true);
  transformControlsHelper.updateMatrixWorld(true);
}

/**
 * "Товсте" попадання по лініях gizmo helper.
 * Якщо threshold замалий, буває так:
 * - вісь світиться (hover спрацював)
 * - але при кліку детекція гізмо зривається
 */
const gizmoTestRaycaster = new THREE.Raycaster();
gizmoTestRaycaster.params.Line = { threshold: 0.6 };
gizmoTestRaycaster.params.Points = { threshold: 0.6 };

/**
 * isPointerOnGizmoHelper()
 */
function isPointerOnGizmoHelper(event) {

  /**
   * Перевіряє, чи курсор зараз над геометрією gizmo (helper TransformControls).
   * Використовуємо окремий Raycaster з підвищеним threshold для Line/Points, щоб легко "попадати" по тонких осях gizmo.
   * Це критично для поведінки: якщо вісь підсвічується, повинно трактувати клік як роботу з gizmo, а не як клік у сцену.
   */
  if (!transformControls.enabled) return false;
  const helper = transformControlsHelper;
  if (!helper || !helper.visible) return false;

  setMouseFromEvent(event);
  gizmoTestRaycaster.setFromCamera(mouse, camera);
  const hits = gizmoTestRaycaster.intersectObject(helper, true).filter((hit) => {
    const o = hit.object;
    if (!o.visible) return false;
    const name = String(o.name || "").toLowerCase();
    if (name.includes("picker")) return false;
    return true;
  });
  return hits.length > 0;
}

// rotate/scale: commit у кінці
transformControls.addEventListener("dragging-changed", (e) => {
  orbitControls.enabled = !e.value;

  if (e.value && selectedObject) {
    pendingBeforeTransformControls = cloneTransformState(selectedObject);
  }

  if (!e.value && selectedObject && pendingBeforeTransformControls) {
    const after = cloneTransformState(selectedObject);

    if (transformsDiffer(pendingBeforeTransformControls, after)) {
      sendOperation({
        type: "transform",
        objId: selectedObject.userData.id,
        data: { before: pendingBeforeTransformControls, after }
      });
    }

    pendingBeforeTransformControls = null;
    orbitControls.enabled = true;
  }
});

// rotate/scale: preview
transformControls.addEventListener("objectChange", () => {
  if (!transformControls.dragging || !selectedObject) return;

  const now = performance.now();
  if (now - lastPreviewSentAt < PREVIEW_INTERVAL_MS) return;
  lastPreviewSentAt = now;

  const after = cloneTransformState(selectedObject);
  sendOperation({ type: "transform_preview", objId: selectedObject.userData.id, data: { after } });
});

/* =========================================================
   8) TRANSLATE DRAG (власний, без DragControls)
   ========================================================= */

let translateDragActive = false;
let translatePointerId = null;
let translateBefore = null;

const translatePlane = new THREE.Plane();
const tmpNormal = new THREE.Vector3();
const tmpHit = new THREE.Vector3();
const translateOffset = new THREE.Vector3();
const tmpIntersect = new THREE.Vector3();

/**
 * startTranslateDrag()
 */
function startTranslateDrag(event, root) {

  /**
   * Старт власного переміщення (translate) без DragControls.
   * Кроки:
   * 1) Запам'ятовуємо pointerId і BEFORE трансформацію (для commit).
   * 2) Вимикаємо OrbitControls, щоб камера не крутилась паралельно.
   * 3) Робимо setPointerCapture — щоб гарантовано отримати pointermove/pointerup навіть якщо курсор піде за межі canvas.
   * 4) Будуємо площину переміщення (перпендикулярно напрямку камери) через поточну позицію об'єкта.
   * 5) Рахуємо offset, щоб об'єкт не "стрибає" при старті drag.
   */
  translateDragActive = true;
  translatePointerId = event.pointerId;
  translateBefore = cloneTransformState(root);

  orbitControls.enabled = false;
  renderer.domElement.setPointerCapture(event.pointerId);

  camera.getWorldDirection(tmpNormal);
  translatePlane.setFromNormalAndCoplanarPoint(tmpNormal, root.position);

  setMouseFromEvent(event);
  raycaster.setFromCamera(mouse, camera);
  raycaster.ray.intersectPlane(translatePlane, tmpHit);

  translateOffset.copy(root.position).sub(tmpHit);
}

/**
 * updateTranslateDrag()
 */
function updateTranslateDrag(event) {

  /**
   * Оновлення позиції під час translate-drag.
   * Перетинаємо промінь курсора з площиною переміщення і додаємо offset.
   * Далі відправляємо transform_preview з throttling (PREVIEW_INTERVAL_MS), щоб:
   * - інші клієнти бачили рух в реальному часі
   * - але мережа/WS не захлинались від надто частих повідомлень.
   */
  if (!translateDragActive || !selectedObject) return;
  if (event.pointerId !== translatePointerId) return;

  setMouseFromEvent(event);
  raycaster.setFromCamera(mouse, camera);

  if (!raycaster.ray.intersectPlane(translatePlane, tmpIntersect)) return;

  selectedObject.position.copy(tmpIntersect).add(translateOffset);

  const now = performance.now();
  if (now - lastPreviewSentAt >= PREVIEW_INTERVAL_MS) {
    lastPreviewSentAt = now;
    const after = cloneTransformState(selectedObject);
    sendOperation({ type: "transform_preview", objId: selectedObject.userData.id, data: { after } });
  }
}

/**
 * endTranslateDrag()
 */
function endTranslateDrag(reason = "up") {

  /**
   * Завершення translate-drag:
   * 1) releasePointerCapture (якщо був).
   * 2) Вмикаємо OrbitControls назад.
   * 3) Рахуємо AFTER трансформацію і, якщо зміни є — відправляємо commit 'transform' (BEFORE+AFTER).
   * Таким чином preview йде часто, а commit — один раз у кінці (зручно для Undo/Redo).
   */
  if (!translateDragActive) return;

  try {
    renderer.domElement.releasePointerCapture(translatePointerId);
  } catch { }

  translateDragActive = false;
  translatePointerId = null;

  orbitControls.enabled = true;

  if (!selectedObject || !translateBefore) {
    translateBefore = null;
    return;
  }

  const after = cloneTransformState(selectedObject);
  if (transformsDiffer(translateBefore, after)) {
    sendOperation({
      type: "transform",
      objId: selectedObject.userData.id,
      data: { before: translateBefore, after }
    });
  }

  translateBefore = null;
}

renderer.domElement.addEventListener("pointermove", (event) => {
  if (currentMode !== "translate") return;
  updateTranslateDrag(event);
});
renderer.domElement.addEventListener("pointerup", () => endTranslateDrag("up"));
renderer.domElement.addEventListener("pointercancel", () => endTranslateDrag("cancel"));
window.addEventListener("blur", () => endTranslateDrag("blur"));
document.addEventListener("visibilitychange", () => {
  if (document.hidden) endTranslateDrag("hidden");
});

/* =========================================================
   9) КОЛІР ДЛЯ МОДЕЛЕЙ (tint)
   ========================================================= */

/**
 * normalizeColor()
 */
function normalizeColor(color) {

  /**
   * Нормалізує значення кольору у формат '#rrggbb' (або робить безпечний fallback на '#ffffff').
   * Використовується перед присвоєнням у матеріали і перед відображенням у UI, щоб уникнути некоректних значень.
   */
  if (typeof color !== "string") return "#ffffff";
  if (color.startsWith("#") && (color.length === 7 || color.length === 4)) return color;
  return "#ffffff";
}

/**
 * applyTintToObject()
 */
function applyTintToObject(root, colorHex) {

  /**
   * Зміна кольору для імпортованих GLB/GLTF моделей.
   * Оскільки GLTF зазвичай є Group зі множиною Mesh-ів, проходимо root.traverse()
   * і для кожного Mesh (і кожного матеріалу, якщо матеріалів кілька) змінюємо material.color.
   * Це дає "tint" — загальне зафарбування моделі через панель кольору.
   */
  const c = new THREE.Color(normalizeColor(colorHex));

  root.traverse((child) => {
    if (!child.isMesh) return;

    const mats = Array.isArray(child.material) ? child.material : [child.material];
    for (const m of mats) {
      if (!m || !m.color) continue;
      m.color.copy(c);
      m.needsUpdate = true;
    }
  });
}

/* =========================================================
   10) ПРИМІТИВИ + ОБ'ЄКТИ
   ========================================================= */

/**
 * createPrimitiveMesh()
 */
function createPrimitiveMesh(type, color) {

  /**
   * Створює примітив сцени.
   * Підтримуються:
   * - cube      -> BoxGeometry
   * - sphere    -> SphereGeometry
   * - rhombus   -> OctahedronGeometry (візуально схоже на "ромб")
   * - triangle  -> TetrahedronGeometry
   */
  let geometry;
  if (type === "sphere") geometry = new THREE.SphereGeometry(0.5, 24, 16);
  else if (type === "rhombus") geometry = new THREE.OctahedronGeometry(0.78);
  else if (type === "triangle") geometry = new THREE.TetrahedronGeometry(0.82);
  else geometry = new THREE.BoxGeometry(1, 1, 1);

  const material = new THREE.MeshStandardMaterial({ color: normalizeColor(color) });
  const mesh = new THREE.Mesh(geometry, material);

  mesh.userData.primitiveType = type;
  mesh.userData.typeLabel = type;

  return mesh;
}

/**
 * addObjectToScene()
 */
function addObjectToScene(objId, object3d, initialData = {}) {

  /**
   * Додає об'єкт у Three.js сцену і в наші словники.
   * Тут ми:
   * - ставимо userData.id (стабільний колаб-ID)
   * - для моделей зберігаємо метадані: isModel/url/tintColor
   * - застосовуємо стартову трансформацію
   * - додаємо у scene та objects{}
   * - оновлюємо меню списку об'єктів.
   */
  object3d.userData.id = objId;
  setObjectCustomName(object3d, initialData.customName || "");

  // Для моделей зберігаємо tintColor
  if (initialData.type === "model" || initialData.url) {
    object3d.userData.isModel = true;
    object3d.userData.fileId = initialData.fileId || object3d.userData.fileId || "";
    object3d.userData.url = initialData.url || object3d.userData.url || "";
    object3d.userData.typeLabel = "model";
    object3d.userData.tintColor = initialData.color || object3d.userData.tintColor || "#ffffff";
  }

  applyTransform(object3d, initialData);

  scene.add(object3d);
  objects[objId] = object3d;

  refreshObjectList();
}

/**
 * removeObjectFromScene()
 */
function removeObjectFromScene(objId) {

  /**
   * Видаляє об'єкт зі сцени та зі словника objects{}.
   * Якщо видаляли саме вибраний об'єкт — спершу знімаємо selection, щоб gizmo не залишився attach-нутим до неіснуючого об'єкта.
   * Після цього оновлюємо меню.
   */
  const obj = objects[objId];
  if (!obj) return;

  if (selectedObject === obj) clearSelection();

  scene.remove(obj);
  delete objects[objId];

  refreshObjectList();
}

/* =========================================================
   10.1) SAVE / LOAD SCENE (stage 1)
   ========================================================= */

function cloneSceneSettingsForFile() {
  return {
    inertia: !!orbitControls.enableDamping,
    showGrid: !!gridHelper.visible,
    showAxes: !!worldAxesHelper.visible,
    showMiniAxis: !!axisWidgetState.visible,
    transformSpace: (transformSpaceEl?.value || transformControls.space || "world").toLowerCase()
  };
}

function getSerializableObjectData(obj) {
  if (!obj?.userData?.id) return null;

  const base = {
    id: obj.userData.id,
    type: getObjectTypeKey(obj),
    customName: normalizeCustomName(obj.userData?.customName || ""),
    color: normalizeColor(getObjectListColorHex(obj) || obj.userData?.tintColor || "#ffffff"),
    position: { x: obj.position.x, y: obj.position.y, z: obj.position.z },
    rotation: { x: obj.rotation.x, y: obj.rotation.y, z: obj.rotation.z },
    scale: { x: obj.scale.x, y: obj.scale.y, z: obj.scale.z }
  };

  if (obj.userData?.isModel) {
    base.fileId = obj.userData.fileId || "";
    base.url = obj.userData.url || "";
  }

  return base;
}

function buildSceneFilePayload() {
  const ids = Object.keys(objects).sort();
  return {
    format: "collab3d-scene",
    version: 1,
    savedAt: new Date().toISOString(),
    app: { name: "Collab3D", schema: 1 },
    sceneSettings: cloneSceneSettingsForFile(),
    objects: ids.map((id) => getSerializableObjectData(objects[id])).filter(Boolean)
  };
}

function downloadTextFile(filename, text, mimeType = "application/json;charset=utf-8") {
  const blob = new Blob([text], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatSceneFileName() {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const mi = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `collab3d_scene_${yyyy}-${mm}-${dd}_${hh}-${mi}-${ss}.collab3d.json`;
}

function saveSceneToFile() {
  const payload = buildSceneFilePayload();
  downloadTextFile(formatSceneFileName(), JSON.stringify(payload, null, 2));
  setStatus(`Сцену збережено: ${payload.objects.length} об'єкт(ів)`);
}

function normalizeLoadedSceneData(raw) {
  if (!raw || typeof raw !== "object") throw new Error("Файл сцени порожній або має некоректний формат.");
  if (raw.format !== "collab3d-scene") throw new Error("Це не файл сцени Collab3D.");

  const sceneSettings = raw.sceneSettings && typeof raw.sceneSettings === "object"
    ? {
      inertia: !!raw.sceneSettings.inertia,
      showGrid: raw.sceneSettings.showGrid !== false,
      showAxes: raw.sceneSettings.showAxes !== false,
      showMiniAxis: raw.sceneSettings.showMiniAxis !== false,
      transformSpace: (raw.sceneSettings.transformSpace || "world").toLowerCase() === "local" ? "local" : "world"
    }
    : {
      inertia: true,
      showGrid: true,
      showAxes: true,
      showMiniAxis: true,
      transformSpace: "world"
    };

  const list = Array.isArray(raw.objects) ? raw.objects : [];
  const normalizedObjects = list.map((item, index) => {
    const type = String(item?.type || "").toLowerCase();
    if (!["cube", "sphere", "rhombus", "triangle", "model"].includes(type)) {
      throw new Error(`Невідомий тип об'єкта у файлі: ${type || `(index ${index})`}`);
    }

    return {
      id: String(item?.id || `loaded_${Date.now()}_${index}`),
      type,
      customName: normalizeCustomName(item?.customName || ""),
      color: normalizeColor(item?.color || "#ffffff"),
      fileId: String(item?.fileId || ""),
      url: String(item?.url || (item?.fileId ? `/models/${item.fileId}` : "")),
      position: {
        x: Number(item?.position?.x) || 0,
        y: Number(item?.position?.y) || 0,
        z: Number(item?.position?.z) || 0
      },
      rotation: {
        x: Number(item?.rotation?.x) || 0,
        y: Number(item?.rotation?.y) || 0,
        z: Number(item?.rotation?.z) || 0
      },
      scale: {
        x: Number(item?.scale?.x) || 1,
        y: Number(item?.scale?.y) || 1,
        z: Number(item?.scale?.z) || 1
      }
    };
  });

  return { sceneSettings, objects: normalizedObjects };
}

function applyLoadedSceneSettings(settings) {
  if (!settings) return;

  orbitControls.enableDamping = !!settings.inertia;
  if (inertiaToggle) inertiaToggle.checked = !!settings.inertia;

  gridHelper.visible = !!settings.showGrid;
  if (gridToggle) gridToggle.checked = !!settings.showGrid;

  worldAxesHelper.visible = !!settings.showAxes;
  if (worldAxesToggle) worldAxesToggle.checked = !!settings.showAxes;

  axisWidgetState.visible = !!settings.showMiniAxis;
  if (miniAxisToggle) miniAxisToggle.checked = !!settings.showMiniAxis;
  updateAxisViewportVisibility();

  const space = settings.transformSpace === "local" ? "local" : "world";
  transformControls.setSpace(space);
  if (transformSpaceEl) transformSpaceEl.value = space;
}

function clearSceneByOperations() {
  flushWheelTransformCommit();
  endTranslateDrag("reset");
  if (selectedObject) clearSelection();

  const ids = Object.keys(objects);
  for (const id of ids) {
    sendOperation({ type: "delete", objId: id, data: buildDeleteDataForUndo(objects[id]) });
  }
}

function sendCreateOperationFromLoadedItem(item) {
  if (item.type === "model") {
    sendOperation({
      type: "import_model",
      objId: item.id,
      data: {
        fileId: item.fileId || "",
        url: item.url || "",
        customName: item.customName || "",
        color: item.color,
        position: item.position,
        rotation: item.rotation,
        scale: item.scale
      }
    });
    return;
  }

  sendOperation({
    type: "create",
    objId: item.id,
    data: {
      type: item.type,
      customName: item.customName || "",
      color: item.color,
      position: item.position,
      rotation: item.rotation,
      scale: item.scale
    }
  });
}

async function loadSceneFromParsedData(parsed) {
  const normalized = normalizeLoadedSceneData(parsed);
  clearSceneByOperations();
  applyLoadedSceneSettings(normalized.sceneSettings);
  for (const item of normalized.objects) sendCreateOperationFromLoadedItem(item);
  setStatus(`Сцену відкрито: ${normalized.objects.length} об'єкт(ів)`);
}

function newScene() {
  if (!confirm("Очистити поточну сцену? Незбережені зміни буде втрачено.")) return;
  clearSceneByOperations();
  applyLoadedSceneSettings({
    inertia: true,
    showGrid: true,
    showAxes: true,
    showMiniAxis: true,
    transformSpace: "world"
  });
  setStatus("Нова сцена");
}

/* =========================================================
   11) ІМПОРТ МОДЕЛЕЙ (upload → url → import_model)
   ========================================================= */

const gltfLoader = new GLTFLoader();
const modelLoading = new Set();

async function uploadModelToServer(file) {
  const form = new FormData();
  form.append("model", file);

  const res = await fetch(`${HTTP_BASE}/upload-model`, { method: "POST", body: form });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Upload failed: ${res.status} ${txt}`);
  }

  const json = await res.json();
  if (!json.ok) throw new Error("Upload failed (ok:false)");
  return json;
}

/**
 * ensureModelPlaceholder()
 */
function ensureModelPlaceholder(objId, data) {

  /**
   * Створює "плейсхолдер" (порожній Group) для моделі.
   * Це потрібно, бо:
   * - повідомлення import_model приходить по WS миттєво
   * - а завантаження GLTF по URL може зайняти час
   * Додаємо Group у сцену одразу, а потім loadModelIntoPlaceholder() підвантажує gltf.scene всередину.
   */
  if (objects[objId]) return objects[objId];

  const root = new THREE.Group();
  root.userData.isModel = true;
  root.userData.fileId = data.fileId || "";
  root.userData.url = data.url || "";
  root.userData.typeLabel = "model";
  root.userData.tintColor = data.color || "#ffffff";

  addObjectToScene(objId, root, { ...data, type: "model" });
  return root;
}

/**
 * loadModelIntoPlaceholder()
 */
function loadModelIntoPlaceholder(url, objId) {

  /**
   * Завантажує GLTF/GLB по URL і вставляє його в існуючий placeholder Group.
   * Алгоритм:
   * - захист від повторного старту (modelLoading Set)
   * - прибираємо старих children у placeholder (якщо були)
   * - додаємо gltf.scene
   * - застосовуємо tintColor (щоб колір моделі збігався у всіх клієнтів).
   */
  if (!url) return;
  if (modelLoading.has(objId)) return;
  modelLoading.add(objId);

  const absoluteUrl = url.startsWith("http") ? url : `${HTTP_BASE}${url}`;

  gltfLoader.load(
    absoluteUrl,
    (gltf) => {
      const root = objects[objId];
      if (!root) {
        modelLoading.delete(objId);
        return;
      }

      while (root.children.length) root.remove(root.children[0]);
      root.add(gltf.scene);

      // tint після завантаження
      applyTintToObject(root, root.userData.tintColor || "#ffffff");

      modelLoading.delete(objId);
    },
    undefined,
    (err) => {
      console.error("GLTF load error:", err);
      modelLoading.delete(objId);
    }
  );
}

/* =========================================================
   12) UI (DOM)
   ========================================================= */

const addCubeBtn = document.getElementById("addCube");
const addSphereBtn = document.getElementById("addSphere");
const addRhombusBtn = document.getElementById("addRhombus");
const addTriangleBtn = document.getElementById("addTriangle");
const deleteSelectedBtn = document.getElementById("deleteSelected");
const cloneSelectedBtn = document.getElementById("cloneSelected");
const editColorBtn = document.getElementById("editColorBtn");

const importModelBtn = document.getElementById("importModel");
const modelFileInput = document.getElementById("modelFileInput");

const colorPicker = document.getElementById("colorPicker");
const undoBtn = document.getElementById("undoBtn");
const redoBtn = document.getElementById("redoBtn");
const panelUndoBtn = document.getElementById("panelUndoBtn");
const panelRedoBtn = document.getElementById("panelRedoBtn");

const modeTranslateBtn = document.getElementById("modeTranslate");
const modeRotateBtn = document.getElementById("modeRotate");
const modeScaleBtn = document.getElementById("modeScale");
const translateGizmoToggle = document.getElementById("translateGizmoToggle");
const rotateGizmoToggle = document.getElementById("rotateGizmoToggle");
const scaleGizmoToggle = document.getElementById("scaleGizmoToggle");

const inertiaToggle = document.getElementById("inertiaToggle");
const gridToggle = document.getElementById("gridToggle");
const worldAxesToggle = document.getElementById("worldAxesToggle");
const miniAxisToggle = document.getElementById("miniAxisToggle");
const transformSpaceEl = document.getElementById("transformSpace");
const showObjectUUIDsToggle = document.getElementById("showObjectUUIDs");
const panelToggleBtn = document.getElementById("panelToggle");
const rightPanelEl = document.getElementById("rightPanel");

const statusEl = document.getElementById("status");
const objectListEl = document.getElementById("objectList");

const inspectorEmptyEl = document.getElementById("inspectorEmpty");
const inspectorContentEl = document.getElementById("inspectorContent");
const selectedTypeEl = document.getElementById("selectedType");
const selectedUUIDEl = document.getElementById("selectedUUID");
const selectedAliasEl = document.getElementById("selectedAlias");
const selectedNameInputEl = document.getElementById("selectedNameInput");
const saveNameBtn = document.getElementById("saveNameBtn");
const resetNameBtn = document.getElementById("resetNameBtn");
const positionStepEl = document.getElementById("positionStep");
const rotationStepEl = document.getElementById("rotationStep");
const scaleStepEl = document.getElementById("scaleStep");
const newSceneBtn = document.getElementById("newSceneBtn");
const saveSceneBtn = document.getElementById("saveSceneBtn");
const openSceneBtn = document.getElementById("openSceneBtn");
const sceneFileInput = document.getElementById("sceneFileInput");

const OBJECT_BASE_NAMES = {
  cube: "куб",
  sphere: "сфера",
  rhombus: "ромб",
  triangle: "трикутник",
  model: "модель"
};

const wheelTransformState = {
  timer: null,
  before: null,
  objId: null
};

const inspectorDragState = {
  active: false,
  pointerId: null,
  group: null,
  axis: null,
  startX: 0,
  startY: 0,
  lastSteps: 0,
  objId: null,
  before: null,
  base: null,
  targetEl: null
};

let lastInspectorSignature = "";

/**
 * setStatus()
 */
function setStatus(text) {

  /**
   * Оновлює статусний текст у UI (наприклад: WS підключено, режим, upload тощо).
   * Це чисто UI-функція, на логіку сцени не впливає.
   */
  statusEl.textContent = text;
}

function formatClockTime(timestamp) {
  if (!timestamp) return "—";
  return new Date(timestamp).toLocaleTimeString("uk-UA", { hour12: false });
}

function ensureSyncIndicator() {
  if (syncIndicatorRoot) return;

  const topbar = document.getElementById("topbar") || document.body;

  syncIndicatorRoot = document.createElement("div");
  syncIndicatorRoot.id = "syncIndicator";
  Object.assign(syncIndicatorRoot.style, {
    display: "inline-flex",
    alignItems: "center",
    gap: "8px",
    marginLeft: "12px",
    padding: "6px 10px",
    borderRadius: "999px",
    background: "rgba(0,0,0,0.28)",
    border: "1px solid rgba(255,255,255,0.08)",
    color: "#d4d4d4",
    fontSize: "12px",
    lineHeight: "1.2",
    whiteSpace: "nowrap",
    zIndex: "35"
  });

  syncIndicatorDot = document.createElement("span");
  Object.assign(syncIndicatorDot.style, {
    width: "10px",
    height: "10px",
    borderRadius: "50%",
    background: "#f0ad4e",
    boxShadow: "0 0 0 3px rgba(240,173,78,0.15)"
  });

  const textWrap = document.createElement("div");
  Object.assign(textWrap.style, { display: "flex", flexDirection: "column", gap: "1px" });

  syncIndicatorLabel = document.createElement("span");
  syncIndicatorLabel.textContent = "Перепідключення...";
  syncIndicatorLabel.style.fontWeight = "600";

  syncIndicatorMeta = document.createElement("span");
  syncIndicatorMeta.textContent = "Остання синхронізація: —";
  syncIndicatorMeta.style.opacity = "0.8";
  syncIndicatorMeta.style.fontSize = "11px";

  textWrap.append(syncIndicatorLabel, syncIndicatorMeta);
  syncIndicatorRoot.append(syncIndicatorDot, textWrap);

  syncOfflineBanner = document.createElement("div");
  syncOfflineBanner.id = "offlineBanner";
  syncOfflineBanner.textContent = "Автономний режим: зміни зараз не синхронізуються із сервером";
  Object.assign(syncOfflineBanner.style, {
    position: "fixed",
    left: "50%",
    top: "56px",
    transform: "translateX(-50%)",
    padding: "8px 14px",
    borderRadius: "10px",
    background: "rgba(136, 34, 34, 0.95)",
    color: "#fff",
    fontSize: "12px",
    fontWeight: "600",
    letterSpacing: "0.01em",
    zIndex: "60",
    display: "none",
    boxShadow: "0 10px 30px rgba(0,0,0,0.35)"
  });

  const statusHost = statusEl?.parentElement === topbar ? statusEl : null;
  if (statusHost && statusEl) {
    statusEl.insertAdjacentElement("afterend", syncIndicatorRoot);
  } else if (topbar.firstElementChild) {
    topbar.appendChild(syncIndicatorRoot);
  } else {
    document.body.appendChild(syncIndicatorRoot);
  }

  document.body.appendChild(syncOfflineBanner);
}

function updateSyncIndicatorUI() {
  if (!syncIndicatorRoot) return;

  const palette = {
    online: { dot: "#62d26f", glow: "rgba(98,210,111,0.16)", label: "Синхронізовано" },
    reconnecting: { dot: "#f0ad4e", glow: "rgba(240,173,78,0.16)", label: "Перепідключення..." },
    offline: { dot: "#ff5f56", glow: "rgba(255,95,86,0.18)", label: "Автономний режим" },
    connecting: { dot: "#7aa2ff", glow: "rgba(122,162,255,0.16)", label: "Підключення..." }
  };

  const preset = palette[syncState] || palette.connecting;
  syncIndicatorDot.style.background = preset.dot;
  syncIndicatorDot.style.boxShadow = `0 0 0 3px ${preset.glow}`;
  syncIndicatorLabel.textContent = preset.label;

  const wsLabel = socket?.readyState === WebSocket.OPEN ? "WS: online" : "WS: offline";
  const httpLabel = healthOk ? "HTTP: ok" : "HTTP: помилка";
  syncIndicatorMeta.textContent = `${wsLabel} · ${httpLabel} · Остання синхронізація: ${formatClockTime(lastSyncAt)}`;

  syncOfflineBanner.style.display = syncState === "offline" ? "block" : "none";
}

function setSyncState(nextState) {
  syncState = nextState;
  updateSyncIndicatorUI();
}

async function runHealthCheck() {
  if (healthCheckInFlight) return;
  healthCheckInFlight = true;

  try {
    const res = await fetch(`${HTTP_BASE}/health`, { cache: "no-store" });
    healthOk = !!res.ok;
  } catch {
    healthOk = false;
  } finally {
    healthCheckInFlight = false;
  }

  if (socket?.readyState === WebSocket.OPEN && healthOk) {
    setSyncState("online");
  } else if (!healthOk) {
    setSyncState("offline");
  } else if (socket?.readyState === WebSocket.CONNECTING) {
    setSyncState("connecting");
  } else {
    setSyncState("reconnecting");
  }
}

function startHealthChecks() {
  if (healthCheckTimer) clearInterval(healthCheckTimer);
  runHealthCheck();
  healthCheckTimer = setInterval(runHealthCheck, 10000);
}

function scheduleSocketReconnect() {
  if (wsReconnectTimer) return;
  const delay = Math.min(10000, 1000 * Math.max(1, wsReconnectAttempts));
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    connectWebSocket();
  }, delay);
}

function sendClientPing() {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;

  try {
    socket.send(JSON.stringify({ type: "client_ping", ts: Date.now() }));
  } catch {
    // Безпечний no-op: reconnect обробиться в close/error.
  }
}

function startClientPingLoop() {
  if (clientPingTimer) clearInterval(clientPingTimer);
  sendClientPing();
  clientPingTimer = setInterval(sendClientPing, 25000);
}

function stopClientPingLoop() {
  if (!clientPingTimer) return;
  clearInterval(clientPingTimer);
  clientPingTimer = null;
}

function handleSocketOpen() {
  wsReconnectAttempts = 0;
  lastSyncAt = Date.now();
  startClientPingLoop();
  setSyncState(healthOk ? "online" : "connecting");
}

function handleSocketClose() {
  stopClientPingLoop();
  setSyncState(healthOk ? "reconnecting" : "offline");
  wsReconnectAttempts += 1;
  scheduleSocketReconnect();
}

function handleSocketError() {
  stopClientPingLoop();
  setSyncState(healthOk ? "reconnecting" : "offline");
}

function connectWebSocket() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;

  socket = new WebSocket(WS_URL);
  setSyncState(wsReconnectAttempts > 0 ? "reconnecting" : "connecting");

  socket.addEventListener("open", handleSocketOpen);
  socket.addEventListener("close", handleSocketClose);
  socket.addEventListener("error", handleSocketError);
  socket.addEventListener("message", handleSocketMessage);
}

function closeTopMenus() {
  document.querySelectorAll(".menu-group[open]").forEach((details) => {
    details.removeAttribute("open");
  });
}

document.querySelectorAll(".menu-group").forEach((details) => {
  details.addEventListener("toggle", () => {
    if (!details.open) return;
    document.querySelectorAll(".menu-group[open]").forEach((other) => {
      if (other !== details) other.removeAttribute("open");
    });
  });
});

document.addEventListener("click", (event) => {
  if (event.target.closest(".menu-group")) return;
  closeTopMenus();
});

/**
 * getObjectListColorHex()
 * Повертає колір об'єкта для списку справа.
 */
function getObjectListColorHex(obj) {
  if (!obj) return null;

  if (obj.userData?.isModel && obj.userData?.tintColor) {
    return normalizeColor(obj.userData.tintColor);
  }

  if (obj.isMesh && obj.material?.color) {
    return `#${obj.material.color.getHexString()}`;
  }

  let found = null;
  obj.traverse?.((ch) => {
    if (found) return;
    if (ch.isMesh && ch.material?.color) {
      found = `#${ch.material.color.getHexString()}`;
    }
  });

  return found;
}

function hexToRgba(hex, alpha = 0.18) {
  if (!hex || typeof hex !== "string" || !hex.startsWith("#") || hex.length !== 7) return null;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function getObjectTypeKey(obj) {
  if (!obj) return "object";
  if (obj.userData?.isModel) return "model";
  return obj.userData?.primitiveType || obj.userData?.typeLabel || "object";
}

function getObjectAliasMap() {
  const aliases = {};
  const counters = {};
  const ids = Object.keys(objects).sort();

  for (const id of ids) {
    const obj = objects[id];
    const typeKey = getObjectTypeKey(obj);
    counters[typeKey] = (counters[typeKey] || 0) + 1;
    aliases[id] = `${OBJECT_BASE_NAMES[typeKey] || typeKey}${counters[typeKey]}`;

    if (obj) {
      obj.userData.aliasName = aliases[id];
    }
  }

  return aliases;
}

function getSelectedAlias(obj) {
  if (!obj?.userData?.id) return "—";
  const aliases = getObjectAliasMap();
  return aliases[obj.userData.id] || obj.userData.id;
}

function normalizeCustomName(name) {
  return String(name ?? "").replace(/\s+/g, " ").trim();
}

function setObjectCustomName(obj, name) {
  if (!obj) return;
  const normalized = normalizeCustomName(name);
  if (normalized) obj.userData.customName = normalized;
  else delete obj.userData.customName;
}

function getObjectDisplayName(obj) {
  if (!obj) return "—";
  return normalizeCustomName(obj.userData?.customName) || getSelectedAlias(obj);
}

function getInspectorTypeLabel(obj) {
  if (!obj) return "—";
  if (obj.userData?.isModel) return "Група (модель)";
  if (obj.isMesh) return "Сітка (Mesh)";
  return obj.type || "Object3D";
}

function getTransformSpaceLabel(value = transformSpaceEl?.value || transformControls.space || "world") {
  return value === "local" ? "локальний" : "світовий";
}

/**
 * refreshObjectList()
 * Перебудовує список об'єктів у правій панелі.
 */
function refreshObjectList() {
  objectListEl.innerHTML = "";

  const ids = Object.keys(objects).sort();
  const aliases = getObjectAliasMap();

  for (const id of ids) {
    const obj = objects[id];
    const alias = aliases[id] || id;
    const displayName = getObjectDisplayName(obj);
    const hasCustomName = !!normalizeCustomName(obj.userData?.customName);

    const row = document.createElement("div");
    row.className = "object-row";

    const btn = document.createElement("button");
    btn.className = "object-entry";
    if (selectedObject === obj) btn.classList.add("selected");

    const hex = getObjectListColorHex(obj) || "#ffffff";
    const bg = hexToRgba(hex, 0.12);
    if (bg) btn.style.background = bg;

    const swatch = document.createElement("span");
    swatch.className = "object-swatch";
    swatch.style.background = hex;

    const texts = document.createElement("span");
    texts.className = "object-texts";

    const label = document.createElement("span");
    label.className = "object-label";
    label.textContent = displayName;
    texts.appendChild(label);

    if (hasCustomName) {
      const sub = document.createElement("span");
      sub.className = "object-sublabel";
      sub.textContent = alias;
      texts.appendChild(sub);
    }

    btn.appendChild(swatch);
    btn.appendChild(texts);
    btn.addEventListener("click", () => selectObject(obj));
    btn.addEventListener("dblclick", () => {
      selectObject(obj);
      selectedNameInputEl.focus();
      selectedNameInputEl.select();
    });

    row.appendChild(btn);

    if (showObjectUUIDsToggle.checked) {
      const meta = document.createElement("div");
      meta.className = "object-meta";
      meta.innerHTML = `UUID: ${obj.uuid}<br>ID: ${id}`;
      row.appendChild(meta);
    }

    objectListEl.appendChild(row);
  }
}

function setMode(mode) {
  currentMode = mode;

  modeTranslateBtn.classList.toggle("active", mode === "translate");
  modeRotateBtn.classList.toggle("active", mode === "rotate");
  modeScaleBtn.classList.toggle("active", mode === "scale");

  const gizmoStateLabel = isGizmoEnabledForMode(mode) ? "gizmo увімкнено" : "gizmo вимкнено";

  if (mode === "translate") setStatus(`Режим: переміщення · ${gizmoStateLabel}`);
  if (mode === "rotate") setStatus(`Режим: обертання · простір: ${getTransformSpaceLabel()} · ${gizmoStateLabel}`);
  if (mode === "scale") setStatus(`Режим: масштабування · простір: ${getTransformSpaceLabel()} · ${gizmoStateLabel}`);

  updateTransformControlsForMode();
  enableHotkeysTRS();
}

/* =========================================================
   HOTKEYS: T / R / S (translate / rotate / scale)
   ========================================================= */
function enableHotkeysTRS() {
  if (enableHotkeysTRS._installed) return;
  enableHotkeysTRS._installed = true;

  window.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const tag = ((document.activeElement && document.activeElement.tagName) || "").toLowerCase();
    const isTyping = tag === "input" || tag === "textarea" || tag === "select";
    if (isTyping) return;

    if (typeof translateDragActive !== "undefined" && translateDragActive) return;
    if (transformControls?.dragging) return;

    const code = e.code;
    const key = (e.key || "").toLowerCase();

    const isT = code === "KeyT" || key === "t";
    const isR = code === "KeyR" || key === "r";
    const isS = code === "KeyS" || key === "s";

    if (isT) { e.preventDefault(); setMode("translate"); return; }
    if (isR) { e.preventDefault(); setMode("rotate"); return; }
    if (isS) { e.preventDefault(); setMode("scale"); return; }
  });
}

function getInspectorInput(group, axis) {
  return inspectorContentEl.querySelector(`.axis-input[data-group="${group}"][data-axis="${axis}"]`);
}

function formatInspectorNumeric(group, axis, obj) {
  if (!obj) return "";
  if (axis === "all") return group === "rotation" ? "0" : "0.0";

  if (group === "position") {
    return obj.position[axis].toFixed(3);
  }

  if (group === "rotation") {
    return THREE.MathUtils.radToDeg(obj.rotation[axis]).toFixed(1);
  }

  return obj.scale[axis].toFixed(3);
}

function updateInspector() {
  if (!selectedObject) {
    inspectorEmptyEl.classList.remove("hidden");
    inspectorContentEl.classList.add("hidden");
    lastInspectorSignature = "";
    return;
  }

  inspectorEmptyEl.classList.add("hidden");
  inspectorContentEl.classList.remove("hidden");

  const alias = getSelectedAlias(selectedObject);
  const customName = normalizeCustomName(selectedObject.userData?.customName);
  const pos = selectedObject.position;
  const rot = selectedObject.rotation;
  const scl = selectedObject.scale;

  const signature = [
    selectedObject.uuid,
    alias,
    customName,
    getInspectorTypeLabel(selectedObject),
    pos.x.toFixed(3), pos.y.toFixed(3), pos.z.toFixed(3),
    THREE.MathUtils.radToDeg(rot.x).toFixed(1),
    THREE.MathUtils.radToDeg(rot.y).toFixed(1),
    THREE.MathUtils.radToDeg(rot.z).toFixed(1),
    scl.x.toFixed(3), scl.y.toFixed(3), scl.z.toFixed(3)
  ].join("|");

  if (signature === lastInspectorSignature) return;
  lastInspectorSignature = signature;

  selectedTypeEl.textContent = getInspectorTypeLabel(selectedObject);
  selectedUUIDEl.textContent = selectedObject.uuid;
  selectedAliasEl.textContent = alias;

  if (document.activeElement !== selectedNameInputEl) {
    selectedNameInputEl.value = customName;
  }
  selectedNameInputEl.placeholder = alias;

  ["position", "rotation", "scale"].forEach((group) => {
    ["x", "y", "z", "all"].forEach((axis) => {
      const input = getInspectorInput(group, axis);
      if (!input) return;
      if (document.activeElement === input) return;
      input.value = formatInspectorNumeric(group, axis, selectedObject);
    });
  });
}

function commitSelectedObjectName(rawName) {
  if (!selectedObject) return;

  const before = normalizeCustomName(selectedObject.userData?.customName);
  const after = normalizeCustomName(rawName);
  if (before === after) {
    updateInspector();
    return;
  }

  setObjectCustomName(selectedObject, after);
  refreshObjectList();
  updateInspector();

  sendOperation({
    type: "rename",
    objId: selectedObject.userData.id,
    data: { before, after }
  });
}

function parseInspectorNumber(raw) {
  if (typeof raw === "number") return raw;
  const normalized = String(raw ?? "")
    .replace(/,/g, ".")
    .replace(/[°\s]/g, "")
    .trim();
  const value = parseFloat(normalized);
  return Number.isFinite(value) ? value : null;
}

function clampPositive(value, fallback = 0.05) {
  return Math.max(fallback, value);
}

function applyUniformDeltaFromBase(group, deltaValue, baseTransform = null) {
  if (!selectedObject) return;
  const base = baseTransform || cloneTransformState(selectedObject);

  if (group === "position") {
    ["x", "y", "z"].forEach((axis) => {
      selectedObject.position[axis] = base.position[axis] + deltaValue;
    });
    return;
  }

  if (group === "rotation") {
    const deltaRadians = THREE.MathUtils.degToRad(deltaValue);
    ["x", "y", "z"].forEach((axis) => {
      selectedObject.rotation[axis] = base.rotation[axis] + deltaRadians;
    });
    return;
  }

  ["x", "y", "z"].forEach((axis) => {
    selectedObject.scale[axis] = clampPositive(base.scale[axis] + deltaValue);
  });
}

function setAbsoluteInspectorValue(group, axis, numericValue) {
  if (!selectedObject) return;

  if (group === "position") {
    selectedObject.position[axis] = numericValue;
    return;
  }

  if (group === "rotation") {
    selectedObject.rotation[axis] = THREE.MathUtils.degToRad(numericValue);
    return;
  }

  selectedObject.scale[axis] = clampPositive(numericValue);
}

function commitInspectorInputValue(inputEl) {
  if (!selectedObject || !inputEl) return false;

  const group = inputEl.dataset.group;
  const axis = inputEl.dataset.axis;
  const before = cloneTransformState(selectedObject);
  const numericValue = parseInspectorNumber(inputEl.value);

  if (numericValue === null) {
    updateInspector();
    return false;
  }

  if (axis === "all") {
    applyUniformDeltaFromBase(group, numericValue, cloneTransformState(selectedObject));
  } else {
    setAbsoluteInspectorValue(group, axis, numericValue);
  }

  const after = cloneTransformState(selectedObject);
  if (!transformsDiffer(before, after)) {
    updateInspector();
    return false;
  }

  sendOperation({ type: "transform", objId: selectedObject.userData.id, data: { before, after } });
  updateInspector();
  return true;
}

function getWheelStep(group) {
  const raw = group === "position"
    ? parseFloat(positionStepEl.value || "0.1")
    : group === "rotation"
      ? parseFloat(rotationStepEl.value || "1")
      : parseFloat(scaleStepEl.value || "0.1");

  if (!Number.isFinite(raw) || raw <= 0) {
    return group === "rotation" ? 1 : 0.1;
  }

  return raw;
}

function applyInspectorStepTransform(group, axis, stepCount, baseTransform = null) {
  if (!selectedObject) return;
  const base = baseTransform || cloneTransformState(selectedObject);
  const step = getWheelStep(group);

  if (axis === "all") {
    applyUniformDeltaFromBase(group, step * stepCount, base);
    return;
  }

  if (group === "position") {
    selectedObject.position[axis] = base.position[axis] + step * stepCount;
  }

  if (group === "rotation") {
    selectedObject.rotation[axis] = base.rotation[axis] + THREE.MathUtils.degToRad(step * stepCount);
  }

  if (group === "scale") {
    selectedObject.scale[axis] = clampPositive(base.scale[axis] + step * stepCount);
  }
}

function startInspectorValueDrag(event, handle) {
  if (!selectedObject || event.button !== 0) return;

  const fieldEl = handle.closest(".axis-field");
  if (!fieldEl) return;

  event.preventDefault();
  flushWheelTransformCommit();

  inspectorDragState.active = true;
  inspectorDragState.pointerId = event.pointerId;
  inspectorDragState.group = handle.dataset.group;
  inspectorDragState.axis = handle.dataset.axis;
  inspectorDragState.startX = event.clientX;
  inspectorDragState.startY = event.clientY;
  inspectorDragState.lastSteps = 0;
  inspectorDragState.objId = selectedObject.userData.id;
  inspectorDragState.before = cloneTransformState(selectedObject);
  inspectorDragState.base = cloneTransformState(selectedObject);
  inspectorDragState.targetEl = fieldEl;

  fieldEl.classList.add("is-dragging");
  document.body.classList.add("drag-value-active");

  try {
    handle.setPointerCapture(event.pointerId);
  } catch { }

  orbitControls.enabled = false;
}

function updateInspectorValueDrag(event) {
  if (!inspectorDragState.active || event.pointerId !== inspectorDragState.pointerId) return;
  if (!selectedObject || selectedObject.userData.id !== inspectorDragState.objId) return;

  const delta = (event.clientX - inspectorDragState.startX) - (event.clientY - inspectorDragState.startY);
  const stepPixels = 12;
  const steps = delta >= 0 ? Math.floor(delta / stepPixels) : Math.ceil(delta / stepPixels);
  if (steps === inspectorDragState.lastSteps) return;

  inspectorDragState.lastSteps = steps;
  applyInspectorStepTransform(
    inspectorDragState.group,
    inspectorDragState.axis,
    steps,
    inspectorDragState.base
  );

  sendOperation({
    type: "transform_preview",
    objId: inspectorDragState.objId,
    data: { after: cloneTransformState(selectedObject) }
  });
  updateInspector();
}

function finishInspectorValueDrag(cancel = false) {
  if (!inspectorDragState.active) return;

  const targetEl = inspectorDragState.targetEl;
  const obj = objects[inspectorDragState.objId];
  const before = inspectorDragState.before;

  if (targetEl) targetEl.classList.remove("is-dragging");
  document.body.classList.remove("drag-value-active");

  if (obj && cancel && before) {
    applyTransform(obj, before);
    sendOperation({ type: "transform_preview", objId: inspectorDragState.objId, data: { after: before } });
  }

  if (obj && !cancel && before) {
    const after = cloneTransformState(obj);
    if (transformsDiffer(before, after)) {
      sendOperation({
        type: "transform",
        objId: inspectorDragState.objId,
        data: { before, after }
      });
    }
  }

  inspectorDragState.active = false;
  inspectorDragState.pointerId = null;
  inspectorDragState.group = null;
  inspectorDragState.axis = null;
  inspectorDragState.lastSteps = 0;
  inspectorDragState.objId = null;
  inspectorDragState.before = null;
  inspectorDragState.base = null;
  inspectorDragState.targetEl = null;

  if (!transformControls.dragging && !translateDragActive) {
    orbitControls.enabled = true;
  }

  updateInspector();
}

function resetWheelTransformState() {
  if (wheelTransformState.timer) {
    clearTimeout(wheelTransformState.timer);
    wheelTransformState.timer = null;
  }
  wheelTransformState.before = null;
  wheelTransformState.objId = null;
}

function flushWheelTransformCommit() {
  if (!wheelTransformState.before || !wheelTransformState.objId) {
    resetWheelTransformState();
    return;
  }

  const obj = objects[wheelTransformState.objId];
  if (!obj) {
    resetWheelTransformState();
    return;
  }

  const after = cloneTransformState(obj);
  if (transformsDiffer(wheelTransformState.before, after)) {
    sendOperation({
      type: "transform",
      objId: wheelTransformState.objId,
      data: { before: wheelTransformState.before, after }
    });
  }

  resetWheelTransformState();
}

function scheduleWheelTransformCommit() {
  if (wheelTransformState.timer) clearTimeout(wheelTransformState.timer);
  wheelTransformState.timer = setTimeout(() => {
    flushWheelTransformCommit();
  }, 180);
}

function applyInspectorWheelTransform(group, axis, direction) {
  if (!selectedObject) return;

  const objId = selectedObject.userData.id;
  if (!wheelTransformState.before || wheelTransformState.objId !== objId) {
    flushWheelTransformCommit();
    wheelTransformState.before = cloneTransformState(selectedObject);
    wheelTransformState.objId = objId;
  }

  if (axis === "all") {
    const current = cloneTransformState(selectedObject);
    const step = getWheelStep(group);
    applyUniformDeltaFromBase(group, step * direction, current);
  } else {
    const step = getWheelStep(group);

    if (group === "position") {
      selectedObject.position[axis] += step * direction;
    }

    if (group === "rotation") {
      selectedObject.rotation[axis] += THREE.MathUtils.degToRad(step * direction);
    }

    if (group === "scale") {
      selectedObject.scale[axis] = clampPositive(selectedObject.scale[axis] + step * direction);
    }
  }

  const after = cloneTransformState(selectedObject);
  sendOperation({ type: "transform_preview", objId, data: { after } });
  updateInspector();
  scheduleWheelTransformCommit();
}

inspectorContentEl.addEventListener("wheel", (event) => {
  const target = event.target.closest(".axis-input.interactive");
  if (!target || !selectedObject) return;

  event.preventDefault();
  event.stopPropagation();
  const group = target.dataset.group;
  const axis = target.dataset.axis;
  const direction = event.deltaY < 0 ? 1 : -1;
  applyInspectorWheelTransform(group, axis, direction);
}, { passive: false });

inspectorContentEl.addEventListener("pointerdown", (event) => {
  const target = event.target.closest(".axis-tag.drag-handle");
  if (!target) return;
  startInspectorValueDrag(event, target);
});

inspectorContentEl.addEventListener("keydown", (event) => {
  const target = event.target.closest(".axis-input.interactive");
  if (!target) return;

  if (event.key === "Enter") {
    event.preventDefault();
    commitInspectorInputValue(target);
    target.blur();
  }

  if (event.key === "Escape") {
    event.preventDefault();
    updateInspector();
    target.blur();
  }
});

inspectorContentEl.addEventListener("focusout", (event) => {
  const target = event.target.closest(".axis-input.interactive");
  if (!target) return;
  commitInspectorInputValue(target);
});

window.addEventListener("pointermove", (event) => {
  updateInspectorValueDrag(event);
});

window.addEventListener("pointerup", (event) => {
  if (inspectorDragState.active && event.pointerId === inspectorDragState.pointerId) {
    finishInspectorValueDrag(false);
  }
});

window.addEventListener("pointercancel", (event) => {
  if (inspectorDragState.active && event.pointerId === inspectorDragState.pointerId) {
    finishInspectorValueDrag(true);
  }
});

saveNameBtn.addEventListener("click", () => {
  commitSelectedObjectName(selectedNameInputEl.value);
});

resetNameBtn.addEventListener("click", () => {
  commitSelectedObjectName("");
});

selectedNameInputEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    commitSelectedObjectName(selectedNameInputEl.value);
    selectedNameInputEl.blur();
  }

  if (event.key === "Escape") {
    event.preventDefault();
    updateInspector();
    selectedNameInputEl.blur();
  }
});

function selectObject(obj) {
  if (!obj) return;

  flushWheelTransformCommit();
  selectedObject = obj;

  if (obj.isMesh && obj.material?.color) {
    colorPicker.value = `#${obj.material.color.getHexString()}`;
  } else if (obj.userData?.isModel) {
    colorPicker.value = normalizeColor(obj.userData.tintColor || "#ffffff");
  }

  refreshObjectList();
  updateInspector();

  // attach gizmo після оновлення UI і після того, як matrices сцени актуальні
  requestAnimationFrame(() => {
    scene.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
    if (selectedObject === obj) updateTransformControlsForMode();
  });
}

function clearSelection() {
  flushWheelTransformCommit();
  selectedObject = null;
  transformControls.visible = false;
  transformControls.enabled = false;
  transformControlsHelper.visible = false;
  transformControls.detach();
  refreshObjectList();
  updateInspector();
}

function buildDeleteDataForUndo(obj) {
  const st = cloneTransformState(obj);
  const customName = normalizeCustomName(obj.userData?.customName);

  if (obj.userData?.isModel && obj.userData?.url) {
    return {
      type: "model",
      fileId: obj.userData.fileId || "",
      url: obj.userData.url,
      color: obj.userData.tintColor || "#ffffff",
      customName,
      ...st
    };
  }

  let color = "#ffffff";
  if (obj.isMesh && obj.material?.color) color = `#${obj.material.color.getHexString()}`;

  return { type: obj.userData?.primitiveType || "cube", color, customName, ...st };
}

function buildCloneData(obj) {
  const st = cloneTransformState(obj);
  st.position.x += 1.2;

  const cloneCustomName = normalizeCustomName(obj.userData?.customName)
    ? `${normalizeCustomName(obj.userData.customName)} копія`
    : "";

  if (obj.userData?.isModel && obj.userData?.url) {
    return {
      operationType: "import_model",
      objId: `model_${Date.now()}`,
      data: {
        type: "model",
        fileId: obj.userData.fileId || "",
        url: obj.userData.url,
        color: obj.userData.tintColor || "#ffffff",
        customName: cloneCustomName,
        ...st
      }
    };
  }

  const color = obj.isMesh && obj.material?.color
    ? `#${obj.material.color.getHexString()}`
    : "#ffffff";

  return {
    operationType: "create",
    objId: `obj_${Date.now()}`,
    data: {
      type: obj.userData?.primitiveType || "cube",
      color,
      customName: cloneCustomName,
      ...st
    }
  };
}

/* =========================================================
   13) UI actions
   ========================================================= */

function sendCreatePrimitive(type) {
  const objId = `obj_${Date.now()}`;
  sendOperation({
    type: "create",
    objId,
    data: {
      type,
      position: { x: 0, y: 0.5, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
      color: colorPicker.value
    }
  });
}

addCubeBtn.addEventListener("click", () => {
  closeTopMenus();
  sendCreatePrimitive("cube");
});

addSphereBtn.addEventListener("click", () => {
  closeTopMenus();
  sendCreatePrimitive("sphere");
});

addRhombusBtn.addEventListener("click", () => {
  closeTopMenus();
  sendCreatePrimitive("rhombus");
});

addTriangleBtn.addEventListener("click", () => {
  closeTopMenus();
  sendCreatePrimitive("triangle");
});

deleteSelectedBtn.addEventListener("click", () => {
  closeTopMenus();
  if (!selectedObject) return;
  sendOperation({ type: "delete", objId: selectedObject.userData.id, data: buildDeleteDataForUndo(selectedObject) });
  clearSelection();
});

cloneSelectedBtn.addEventListener("click", () => {
  closeTopMenus();
  if (!selectedObject) return;
  const cloneData = buildCloneData(selectedObject);
  sendOperation({ type: cloneData.operationType, objId: cloneData.objId, data: cloneData.data });
});

editColorBtn.addEventListener("click", () => {
  closeTopMenus();
  if (!selectedObject) return;
  colorPicker.click();
});

importModelBtn.addEventListener("click", () => {
  closeTopMenus();
  modelFileInput.value = "";
  modelFileInput.click();
});

modelFileInput.addEventListener("change", async () => {
  const file = modelFileInput.files?.[0];
  if (!file) return;

  try {
    setStatus("Завантаження моделі на сервер...");
    const up = await uploadModelToServer(file);

    const objId = `model_${Date.now()}`;
    const data = {
      fileId: up.fileId || "",
      url: up.url,
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
      color: "#ffffff"
    };

    sendOperation({ type: "import_model", objId, data });
    setStatus(`Модель завантажена: ${file.name}`);
  } catch (err) {
    console.error(err);
    setStatus("Помилка upload (дивись console)");
  }
});

colorPicker.addEventListener("input", () => {
  if (!selectedObject) return;

  const objId = selectedObject.userData.id;
  let before = "#ffffff";

  if (selectedObject.isMesh && selectedObject.material?.color) {
    before = `#${selectedObject.material.color.getHexString()}`;
  } else if (selectedObject.userData?.isModel) {
    before = normalizeColor(selectedObject.userData.tintColor || "#ffffff");
  }

  const after = normalizeColor(colorPicker.value);

  if (selectedObject.isMesh && selectedObject.material?.color) {
    selectedObject.material.color.set(after);
    selectedObject.material.needsUpdate = true;
  } else {
    selectedObject.userData.tintColor = after;
    applyTintToObject(selectedObject, after);
  }

  refreshObjectList();
  updateInspector();
  sendOperation({ type: "color", objId, data: { before, after } });
});

undoBtn.addEventListener("click", () => {
  closeTopMenus();
  sendOperation({ type: "undo_request" });
});
redoBtn.addEventListener("click", () => {
  closeTopMenus();
  sendOperation({ type: "redo_request" });
});

panelUndoBtn?.addEventListener("click", () => undoBtn.click());
panelRedoBtn?.addEventListener("click", () => redoBtn.click());

newSceneBtn?.addEventListener("click", () => newScene());
saveSceneBtn?.addEventListener("click", () => saveSceneToFile());
openSceneBtn?.addEventListener("click", () => sceneFileInput?.click());
sceneFileInput?.addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    await loadSceneFromParsedData(parsed);
  } catch (err) {
    console.error("Open scene error:", err);
    alert(`Не вдалося відкрити сцену: ${err.message || err}`);
    setStatus("Помилка відкриття сцени");
  } finally {
    sceneFileInput.value = "";
  }
});

modeTranslateBtn.addEventListener("click", () => setMode("translate"));
modeRotateBtn.addEventListener("click", () => setMode("rotate"));
modeScaleBtn.addEventListener("click", () => setMode("scale"));

function bindModeGizmoToggle(mode, toggleEl) {
  if (!toggleEl) return;
  toggleEl.checked = isGizmoEnabledForMode(mode);
  toggleEl.addEventListener("change", () => {
    gizmoVisibilityByMode[mode] = toggleEl.checked;
    if (mode === "translate" && translateDragActive) {
      endTranslateDrag("toggle");
    }
    if (currentMode === mode) {
      setMode(mode);
    } else {
      updateTransformControlsForMode();
    }
  });
}

bindModeGizmoToggle("translate", translateGizmoToggle);
bindModeGizmoToggle("rotate", rotateGizmoToggle);
bindModeGizmoToggle("scale", scaleGizmoToggle);

inertiaToggle.checked = orbitControls.enableDamping;
inertiaToggle.addEventListener("change", () => {
  orbitControls.enableDamping = inertiaToggle.checked;
  if (!inertiaToggle.checked) orbitControls.update();
});

gridToggle.checked = gridHelper.visible;
gridToggle.addEventListener("change", () => {
  gridHelper.visible = gridToggle.checked;
});

worldAxesToggle.checked = worldAxesHelper.visible;
worldAxesToggle.addEventListener("change", () => {
  worldAxesHelper.visible = worldAxesToggle.checked;
});

miniAxisToggle.checked = axisWidgetState.visible;
miniAxisToggle.addEventListener("change", () => {
  axisWidgetState.visible = miniAxisToggle.checked;
  updateAxisViewportVisibility();
});

transformSpaceEl.value = transformControls.space || "world";
transformSpaceEl.addEventListener("change", () => {
  transformControls.setSpace(transformSpaceEl.value);
  updateTransformControlsForMode();

  if (currentMode === "translate") {
    setStatus(`Простір: ${getTransformSpaceLabel()} · буде помітно в режимах обертання та масштабу`);
  } else if (currentMode === "rotate") {
    setStatus(`Режим: обертання · простір: ${getTransformSpaceLabel()}`);
  } else if (currentMode === "scale") {
    setStatus(`Режим: масштабування · простір: ${getTransformSpaceLabel()}`);
  }
});

showObjectUUIDsToggle.addEventListener("change", () => refreshObjectList());

panelToggleBtn.addEventListener("click", () => {
  const collapsed = rightPanelEl.classList.toggle("is-collapsed");
  panelToggleBtn.classList.toggle("is-collapsed", collapsed);
  updateAxisViewportDock();
  setTimeout(resizeAxisViewport, 250);
});

ensureSyncIndicator();
updateAxisViewportVisibility();
updateInspector();
startHealthChecks();
connectWebSocket();
/* =========================================================
   14) KEY FIX: pointerdown CAPTURE логіка gizmo vs selection
   =========================================================

   Коли режим rotate/scale і gizmo активне:
   - якщо курсор на лінії gizmo (або axis вже визначена),
     НЕ скидаємо selection і НЕ даємо OrbitControls стартувати.

   Тобто навіть якщо клік "не попав" у саму фігуру,
   але попав у лінію gizmo -> керуємо ОБ'ЄКТОМ.
*/

renderer.domElement.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  if (translateDragActive || transformControls.dragging || inspectorDragState.active) return;

  scene.updateMatrixWorld(true);
  camera.updateMatrixWorld(true);

  // Спочатку завжди пробуємо вибір об'єкта по сцені.
  // Це дозволяє перевибрати інший об'єкт навіть тоді, коли gizmo вже показане.
  setMouseFromEvent(event);
  raycaster.setFromCamera(mouse, camera);
  const rawHits = raycaster.intersectObjects(Object.values(objects), true);
  const firstValidHit = rawHits.find((hit) => !!getSelectableRoot(hit.object));
  const root = firstValidHit ? getSelectableRoot(firstValidHit.object) : null;

  const clickedGizmo = !!selectedObject && transformControls.visible && isPointerOnGizmoHelper(event);

  // Якщо курсор на gizmo, але під ним є інший об'єкт — пріоритет віддаємо саме перевибору об'єкта.
  if (clickedGizmo && (!root || root === selectedObject)) {
    // Даємо TransformControls самому обробити клік/drag по gizmo.
    return;
  }

  if (!root) {
    clearSelection();
    return;
  }

  const wasSelected = selectedObject === root;
  selectObject(root);

  if (currentMode === "translate" && !isGizmoEnabledForMode("translate")) {
    startTranslateDrag(event, root);
    return;
  }

  requestAnimationFrame(() => {
    if (selectedObject === root) updateTransformControlsForMode();
  });
}, true);

/* =========================================================
   15) WEBSOCKET incoming + snapshot
   ========================================================= */

function handleSocketMessage(event) {
  let msg;
  try { msg = JSON.parse(event.data); } catch { return; }

  lastSyncAt = Date.now();
  if (healthOk) setSyncState("online");

  if (msg.type === "client_pong") {
    return;
  }

  if (msg.type === "snapshot") {
    applySnapshot(msg.data);
    return;
  }

  if (msg.type === "transform_preview") {
    const obj = objects[msg.objId];
    if (!obj) return;
    applyTransform(obj, msg.data?.after);
    return;
  }

  if (msg.type === "create") {
    const data = msg.data || {};
    const mesh = createPrimitiveMesh(data.type, data.color);
    addObjectToScene(msg.objId, mesh, data);
    return;
  }

  if (msg.type === "import_model") {
    const data = msg.data || {};
    if (!data.url) return;

    const root = ensureModelPlaceholder(msg.objId, data);
    root.userData.fileId = data.fileId || root.userData.fileId || "";
    root.userData.tintColor = data.color || root.userData.tintColor || "#ffffff";

    applyTransform(root, data);
    loadModelIntoPlaceholder(data.url, msg.objId);
    return;
  }

  if (msg.type === "delete") {
    removeObjectFromScene(msg.objId);
    return;
  }

  if (msg.type === "transform") {
    const obj = objects[msg.objId];
    if (!obj) return;
    applyTransform(obj, msg.data?.after || msg.data);
    return;
  }

  if (msg.type === "rename") {
    const obj = objects[msg.objId];
    if (!obj) return;
    setObjectCustomName(obj, msg.data?.after || "");
    refreshObjectList();
    updateInspector();
    return;
  }

  if (msg.type === "color") {
    const obj = objects[msg.objId];
    if (!obj) return;

    const after = normalizeColor(msg.data?.after || msg.data || "#ffffff");

    if (obj.isMesh && obj.material?.color) {
      obj.material.color.set(after);
      obj.material.needsUpdate = true;
    } else {
      obj.userData.tintColor = after;
      applyTintToObject(obj, after);
    }

    if (selectedObject === obj) colorPicker.value = after;
    refreshObjectList();
    updateInspector();
  }
}

/**
 * applySnapshot()
 */
function applySnapshot(snapshot = {}) {

  /**
   * Обробляє snapshot від сервера (повний стан сцени).
   * Кроки:
   * 1) Видалити локальні об'єкти, яких немає в snapshot (щоб не було розсинхрону).
   * 2) Для кожного елемента snapshot:
   *    - якщо модель: ensure placeholder, застосувати трансформацію, завантажити URL, застосувати tint
   *    - якщо примітив: створити або оновити mesh + колір + трансформацію
   * 3) Оновити меню і gizmo (updateTransformControlsForMode).
   */
  for (const id of Object.keys(objects)) {
    if (!snapshot[id]) removeObjectFromScene(id);
  }

  for (const [id, data] of Object.entries(snapshot)) {
    const existing = objects[id];

    if (data.type === "model") {
      const root = existing || ensureModelPlaceholder(id, data);
      root.userData.tintColor = data.color || root.userData.tintColor || "#ffffff";
      setObjectCustomName(root, data.customName || "");

      applyTransform(root, data);
      loadModelIntoPlaceholder(data.url, id);

      // якщо модель вже завантажена — tint одразу
      applyTintToObject(root, root.userData.tintColor);

      continue;
    }

    if (!existing) {
      const mesh = createPrimitiveMesh(data.type, data.color);
      addObjectToScene(id, mesh, data);
    } else {
      setObjectCustomName(existing, data.customName || "");
      applyTransform(existing, data);
      if (existing.isMesh && existing.material?.color) {
        existing.material.color.set(normalizeColor(data.color));
        existing.material.needsUpdate = true;
      }
    }
  }

  if (selectedObject && !objects[selectedObject.userData?.id]) {
    selectedObject = null;
  }

  refreshObjectList();
  updateInspector();
  requestAnimationFrame(() => {
    scene.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
    updateTransformControlsForMode();
  });
}

/* =========================================================
   16) INIT + RESIZE + LOOP
   ========================================================= */

setMode("translate");
updateTransformControlsForMode();

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  updateAxisViewportDock();
  resizeAxisViewport();
});
updateAxisViewportDock();
resizeAxisViewport();

/**
 * animate()
 */
function animate(now = performance.now()) {

  /**
   * Основний render-loop:
   * - requestAnimationFrame
   * - orbitControls.update() (damping)
   * - renderer.render(scene, camera)
   * В цьому проєкті логіка drag/WS в подіях, тому animate робить тільки рендер і плавність орбіти.
   */
  requestAnimationFrame(animate);
  updateAxisCameraTween(now);
  orbitControls.update();
  updateInspector();

  axisWidgetRoot.quaternion.copy(camera.quaternion).invert();

  renderer.render(scene, camera);
  if (axisWidgetState.visible) {
    axisRenderer.render(axisScene, axisCamera);
  }
}
animate();
