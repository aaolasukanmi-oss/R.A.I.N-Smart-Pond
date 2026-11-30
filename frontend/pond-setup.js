(function (global) {
  "use strict";

  const MAX_PONDS = 20;

  function createPond(index) {
    return {
      id: `pond-${global.crypto && global.crypto.randomUUID ? global.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`}`,
      name: `Pond ${index}`,
      fishSpecies: null,
      isActive: index === 1
    };
  }

  function validateState(value) {
    if (!value || !["single", "multiple"].includes(value.mode) || !Array.isArray(value.ponds)) {
      throw new Error("Saved pond setup has an invalid format.");
    }
    if (value.ponds.length < 1 || value.ponds.length > MAX_PONDS) {
      throw new Error(`Saved pond setup must contain between 1 and ${MAX_PONDS} ponds.`);
    }
    if (value.mode === "single" && value.ponds.length !== 1) {
      throw new Error("Saved single-pond setup must contain exactly one pond.");
    }
    if (value.mode === "multiple" && value.ponds.length < 2) {
      throw new Error("Saved multiple-pond setup must contain at least two ponds.");
    }

    const activeCount = value.ponds.filter(pond => pond && pond.isActive === true).length;
    const pondIds = new Set(value.ponds.map(pond => pond && pond.id));
    if (activeCount !== 1 || pondIds.size !== value.ponds.length || value.ponds.some(pond =>
      !pond || typeof pond.id !== "string" || typeof pond.name !== "string" ||
      typeof pond.isActive !== "boolean" ||
      !(pond.fishSpecies === null || typeof pond.fishSpecies === "string")
    )) {
      throw new Error("Saved pond setup contains invalid pond details.");
    }
    return value;
  }

  function create(userId, storage) {
    if (userId === undefined || userId === null || String(userId).trim() === "") {
      throw new Error("A user ID is required to load pond setup.");
    }

    const localStorage = storage || global.localStorage;
    const storageKey = `lcfpwqms_pond_setup_${encodeURIComponent(String(userId))}`;
    const saved = localStorage.getItem(storageKey);
    let state;

    if (saved) {
      state = validateState(JSON.parse(saved));
    } else {
      state = { mode: "single", ponds: [createPond(1)] };
      localStorage.setItem(storageKey, JSON.stringify(state));
    }

    function persist(nextState) {
      const validatedState = validateState(nextState);
      localStorage.setItem(storageKey, JSON.stringify(validatedState));
      state = validatedState;
      return getState();
    }

    function getState() {
      return JSON.parse(JSON.stringify(state));
    }

    function addPondTo(ponds) {
      if (ponds.length >= MAX_PONDS) {
        throw new Error(`A farm can have at most ${MAX_PONDS} ponds in this setup.`);
      }
      const pond = createPond(ponds.length + 1);
      pond.isActive = false;
      ponds.push(pond);
      return pond;
    }

    function switchToSingle() {
      const nextState = getState();
      // Keep Pond 1 and its species intact; only extra pond records are removed.
      nextState.ponds = [nextState.ponds[0]];
      nextState.mode = "single";
      nextState.ponds[0].isActive = true;
      return persist(nextState);
    }

    return {
      getState,
      setSpecies(pondId, fishSpecies) {
        const species = typeof fishSpecies === "string" ? fishSpecies.trim() : "";
        const nextState = getState();
        const pond = nextState.ponds.find(item => item.id === pondId);
        if (!pond) throw new Error("The selected pond no longer exists.");
        pond.fishSpecies = species || null;
        return persist(nextState);
      },
      setActive(pondId) {
        const nextState = getState();
        if (!nextState.ponds.some(item => item.id === pondId)) {
          throw new Error("The selected pond no longer exists.");
        }
        nextState.ponds.forEach(pond => {
          pond.isActive = pond.id === pondId;
        });
        return persist(nextState);
      },
      setPondCount(count) {
        if (!Number.isInteger(count) || count < 1 || count > MAX_PONDS) {
          throw new Error(`Choose between 1 and ${MAX_PONDS} ponds.`);
        }
        if (count === 1) return switchToSingle();

        const nextState = getState();
        while (nextState.ponds.length < count) addPondTo(nextState.ponds);
        nextState.ponds = nextState.ponds.slice(0, count);
        nextState.mode = "multiple";
        if (!nextState.ponds.some(pond => pond.isActive)) nextState.ponds[0].isActive = true;
        return persist(nextState);
      },
      addPond() {
        const nextState = getState();
        addPondTo(nextState.ponds);
        nextState.mode = "multiple";
        return persist(nextState);
      },
      switchToSingle
    };
  }

  global.PondSetupStore = { create, maxPonds: MAX_PONDS };
})(window);
