"use strict";

(() => {
    const button = document.getElementById("gardenAiButton");
    const dialog = document.getElementById("gardenAiDialog");
    const title = document.getElementById("gardenAiTitle");
    const description = document.getElementById("gardenAiDescription");
    const duration = document.getElementById("gardenAiDuration");
    const start = document.getElementById("gardenAiStart");
    const status = document.getElementById("gardenAiStatus");
    const results = document.getElementById("gardenAiResults");
    const actionSeconds = .5;
    let runId = 0;

    function randomFrom(seed) {
        return () => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return seed / 4294967296;
        };
    }

    function samplePlant(type, random, earthworm) {
        const size = getRandomSize(random);
        const plant = {
            type,
            size: earthworm ? Math.max(size, getRandomSize(random)) : size,
            carrotVariant: type === "carrot" ? getRandomCarrotVariant(random) : null,
            plantVariant: type === "carrot" ? null : getRandomPlantVariant(random),
            cloverVariant: type === "clover" ? getRandomCloverVariant(random) : null
        };
        if (type === "halloweenPumpkin") {
            const roll = random();
            plant.pumpkinFace = roll < .01 ? "blood" : roll < .31 ? "smile" : "normal";
        }
        return plant;
    }

    function sampleFruit(plant, random) {
        return {
            size: getBerrySize(random),
            variant: plant.plantVariant || "normal",
            giftGemValue: plant.type === "christmasTree" ? 1 + Math.floor(random() * 20) : undefined
        };
    }

    function payout(plant, fruit, weather) {
        if (fruit && plant.type === "christmasTree") {
            return [0, christmasGiftGems(plant, fruit)];
        }
        if (plant.type === "fireLily") {
            return [singlePlantCoinPrice(plant, weather), plant.fireLilyReward || 0];
        }
        return [
            fruit ? fruitCoinPrice(plant, fruit, weather) : singlePlantCoinPrice(plant, weather),
            countHarvestEffects(plant, fruit)
        ];
    }

    function growSeconds(type, level, speed) {
        const custom = modPlant(type);
        const base = PLANT_GROWTH_SECONDS[type] ?? 60;
        const seconds = type === "sunflower" ? 10 : custom?.growTime ?? Math.max(1, base - level);
        return Math.max(1, Math.ceil(seconds / speed));
    }

    function snapshot(horizon) {
        const now = gamePaused ? pauseStartedAt : Date.now();
        const weather = currentWeather;
        const fruitSpeed = effectiveGrowthSpeed();
        const plotBoost = plotPlantGrowthBoost();
        const speed = fruitSpeed * plotBoost;
        const chickens = chickenGrowthTargets();
        const bees = beeGrowthBonuses();
        const earthworm = game.animals.some(pet => pet.type === "earthworm");
        const startingLevel = currentPlayerLevel();
        const startingXP = Number(game.xp) || 0;
        const plants = [];
        for (const original of game.plants) {
            if (original.favorite) continue;
            const interval = plantFruitInterval(original.type);
            const single = original.type === "carrot" || isSingleHarvestPlant(original.type);
            if (!interval && (!single || plantProtected(original))) continue;
            if (original.type === "fireLily" && !original.grown) continue;
            const plant = {...original, weatherEffects: {...original.weatherEffects}};
            const fruitEvery = Math.max(1, Math.ceil(interval / fruitSpeed));
            const growth = plant.grown ? 0 : Math.ceil(plantGrowthRemaining(original, now, fruitSpeed,
                chickens, bees.get(original)?.multiplier, plotBoost));
            const elapsed = plant.lastFruitAt ? (now - plant.lastFruitAt) / 1000 : 0;
            plants.push({
                plant, interval: interval ? fruitEvery : 0,
                ready: interval ? growth + Math.max(0, fruitEvery - Math.floor(elapsed)) : growth,
                fruits: interval ? (plant.fruits || []).filter(fruit => !fruit.favorite).map(fruit => ({...fruit})) : []
            });
        }

        // Match the spacing check used when planting on the real plot.
        let openSpots = 0;
        for (let x = 2; x < 99; x += 3.1) {
            for (let y = 2; y < 99; y += 3.1) {
                if (!game.plants.some(plant => (plant.x - x) ** 2 + (plant.y - y) ** 2 < 9)) openSpots++;
            }
        }
        const freeSpots = Math.min(openSpots, Math.max(0, plotCapacity() - game.plants.length));
        const plantsInShop = Object.keys(SEED_PRICES);
        const types = [...plantsInShop, ...Object.keys(LIMITED_SEED_PRICES), "christmasTree", ...Object.keys(game.modPlants || {})];
        const offers = [];
        const random = randomFrom(95017);
        for (const type of types) {
            const seedCount = game[inventorySeedKey(type)];
            const inventory = seedCount === "Infinity" ? Infinity : Math.max(0, Number(seedCount) || 0);
            const available = Object.hasOwn(SEED_PRICES, type) && !seedOfferHidden(type);
            const currency = seedShopCurrency(type);
            const price = available ? SEED_PRICES[type] : Infinity;
            if (!available && !inventory) continue;
            const interval = plantFruitInterval(type);
            const fruitEvery = interval ? Math.max(1, Math.ceil(interval / fruitSpeed)) : 0;
            const [coins, gems] = Array.from({length: 160}, () => {
                const plant = samplePlant(type, random, earthworm);
                return payout(plant, interval ? sampleFruit(plant, random) : null, weather);
            }).reduce(([coins, gems], [c, g]) => [coins + c / 160, gems + g / 160], [0, 0]);
            offers.push({type, inventory, currency, price, interval: fruitEvery, coins, gems});
        }
        const balance = key => Number.isFinite(Number(game[key])) ? Number(game[key]) : 0;
        return {startingLevel, startingXP, initial: {coins: balance("coins"), gems: balance("gems")},
            plants, freeSpots, offers, weather, horizon, earthworm, speed};
    }

    function simulate(model, policy, seed) {
        const rng = randomFrom(seed);
        const wallet = {...model.initial};
        const crops = model.plants.map(entry => ({...entry, fruits: entry.fruits.slice()}));
        const stock = new Map(model.offers.map(offer => [offer.type, offer.inventory]));
        const stages = new Map();
        let {startingLevel: level, startingXP: xp, freeSpots} = model;
        let xpEarned = 0;
        let time = 0;
        let nextChoices = null;
        let choiceLevel = null;

        function earnXP(amount) {
            xpEarned += amount;
            xp += amount;
            while (xp >= xpNeeded(level)) {
                xp -= xpNeeded(level);
                level++;
            }
        }

        function harvest(plant, fruit) {
            const [coins, gems] = payout(plant, fruit, model.weather);
            wallet.coins += coins;
            wallet.gems += gems;
            earnXP(ACTION_XP.harvest);
        }

        function rankedChoices() {
            if (choiceLevel === level && nextChoices) return nextChoices;
            choiceLevel = level;
            const rank = (offer, buy) => {
                const grow = growSeconds(offer.type, level, model.speed);
                const firstHarvest = grow + offer.interval;
                const span = Math.min(policy.investmentTime, model.horizon);
                const harvests = offer.interval ? Math.max(1, 1 + Math.floor((span - firstHarvest) / offer.interval)) : 1;
                const seconds = offer.interval ? firstHarvest + (harvests - 1) * offer.interval : grow;
                const cost = key => buy && offer.currency === key ? offer.price : 0;
                const rate = value => Math.sign(value) * Math.log1p(Math.abs(value) * 60 / seconds);
                const score = rate(offer.coins * harvests - cost("coins")) * policy.weights[0] +
                    rate(offer.gems * harvests - cost("gems")) * policy.weights[1] +
                    rate(ACTION_XP.plant + (buy ? ACTION_XP.purchase : 0) + ACTION_XP.harvest * harvests) * policy.weights[2];
                return {offer, buy, firstHarvest, score};
            };
            nextChoices = model.offers.flatMap(offer => Number.isFinite(offer.price)
                ? [rank(offer, false), rank(offer, true)] : [rank(offer, false)])
                .sort((a, b) => b.score - a.score);
            return nextChoices;
        }

        function plantNext() {
            let waitingFor = null;
            for (const choice of rankedChoices()) {
                const {offer, buy, firstHarvest, score} = choice;
                const remaining = model.horizon - time;
                if (score <= 0 || firstHarvest > remaining) continue;
                if (buy ? stock.get(offer.type) > 0 : !stock.get(offer.type)) continue;
                if (buy && wallet[offer.currency] < offer.price) {
                    if (crops.length && offer.interval && remaining >= 2 * firstHarvest &&
                        offer.price <= Math.max(wallet[offer.currency], 1) * policy.saveFor && waitingFor === null) {
                        waitingFor = score;
                    }
                    continue;
                }
                if (waitingFor !== null && score < waitingFor * .75 &&
                    freeSpots <= Math.max(1, Math.ceil(model.freeSpots * .25))) return false;
                const grow = firstHarvest - offer.interval;
                const plant = samplePlant(offer.type, rng, model.earthworm);
                if (buy) {
                    wallet[offer.currency] -= offer.price;
                    earnXP(ACTION_XP.purchase);
                } else {
                    stock.set(offer.type, stock.get(offer.type) - 1);
                }
                earnXP(ACTION_XP.plant);
                crops.push({plant, interval: offer.interval, ready: time + grow + offer.interval});
                freeSpots--;
                const stage = Math.floor(time / (model.horizon / 3));
                const key = stage + ":" + offer.type;
                const step = stages.get(key) || {stage, type: offer.type, planted: 0, bought: 0};
                step.planted++;
                step.bought += Number(buy);
                stages.set(key, step);
                return true;
            }
            return false;
        }

        while (time <= model.horizon) {
            let nextTime = Infinity;
            let pick = -1;
            for (let index = 0; index < crops.length; index++) {
                const crop = crops[index];
                const harvestAt = crop.fruits?.length ? 0 : crop.ready;
                if (harvestAt < nextTime) {
                    nextTime = harvestAt;
                    pick = index;
                }
            }
            if (nextTime <= time) {
                const crop = crops[pick];
                if (crop.fruits?.length) {
                    harvest(crop.plant, crop.fruits.shift());
                } else if (crop.interval) {
                    harvest(crop.plant, sampleFruit(crop.plant, rng));
                    const capacity = Math.max(1, Math.floor(crop.plant.size * 2));
                    const overdueFruit = Math.floor((time - crop.ready) / crop.interval);
                    crop.ready += crop.interval * Math.max(1, overdueFruit + 2 - capacity);
                } else {
                    harvest(crop.plant);
                    crops[pick] = crops.at(-1);
                    crops.pop();
                    freeSpots++;
                }
                time += actionSeconds;
            } else if (freeSpots > 0 && plantNext()) {
                time += actionSeconds;
            } else {
                time = nextTime;
            }
        }
        return {
            values: [wallet.coins - model.initial.coins, wallet.gems - model.initial.gems, xpEarned],
            levels: level - model.startingLevel,
            steps: Array.from(stages.values())
        };
    }

    function makePolicies() {
        const random = randomFrom(24691);
        const weights = [[1,0,0], [0,1,0], [0,0,1], [1,1,1], [1,3,1], [1,1,3]];
        while (weights.length < 16) weights.push(Array.from({length: 3}, () => 10 ** (random() * 3 - 1.5)));
        return weights.flatMap(weights => [
            {weights, investmentTime: 90, saveFor: 0},
            {weights, investmentTime: 360, saveFor: 8}
        ]);
    }

    const format = value => new Intl.NumberFormat(game.language, {maximumFractionDigits: 1, signDisplay: "exceptZero"}).format(value);

    function showResults(training) {
        const best = [0, 1, 2].map(index => training.reduce((best, row) =>
            row.values[index] > best.values[index] ? row : best));
        const extremes = best.map((row, index) => {
            const high = row.values[index];
            const low = Math.min(...training.map(candidate => candidate.values[index]));
            return {high, low};
        });
        const balancedScore = row => row.values.reduce((total, value, index) => {
            const {high, low} = extremes[index];
            return total + (high === low ? 1 : (value - low) / (high - low));
        }, 0);
        const balanced = training.reduce((best, row) => balancedScore(row) > balancedScore(best) ? row : best);
        const labels = [
            tr("Nejvíc coinů", "Most coins", "Meiste Münzen"),
            tr("Nejvíc gemů", "Most gems", "Meiste Edelsteine"),
            tr("Nejrychlejší levelování", "Fastest leveling", "Schnellster Stufenaufstieg"),
            tr("Vyvážený postup", "Balanced strategy", "Ausgewogene Strategie")
        ];
        [ ...best, balanced ].forEach((row, index) => {
            const card = document.createElement("details");
            card.open = index === 0;
            const heading = document.createElement("summary");
            heading.textContent = labels[index];
            const values = document.createElement("p");
            values.textContent = format(row.values[0]) + " 💰 · " + format(row.values[1]) + " 💎 · " +
                format(row.levels) + " ★ · " + format(row.values[2]) + " XP";
            const list = document.createElement("ol");
            const phases = [tr("Začátek", "Early", "Anfang"), tr("Prostředek", "Middle", "Mitte"), tr("Závěr", "Late", "Ende")];
            for (const [phase, label] of phases.entries()) {
                const steps = row.steps.filter(step => step.stage === phase);
                if (!steps.length) continue;
                const item = document.createElement("li");
                item.textContent = label + " · " + steps.map(({type, planted, bought}) => {
                    const count = bought ? " (" + tr("koupit ", "buy ", "kaufen ") + bought + "×)" : "";
                    return plantName(type) + " " + planted + "×" + count;
                }).join(", ");
                list.append(item);
            }
            if (!list.childElementCount) {
                const item = document.createElement("li");
                item.textContent = tr("Sklízet dostupné plody a zralé jednorázové rostliny.", "Harvest available fruit and ripe single-harvest crops.", "Verfügbare Früchte und reife Einmalpflanzen ernten.");
                list.append(item);
            }
            const hint = document.createElement("small");
            hint.textContent = tr("Příklad výsadby z jednoho pokusu. Průběžně sklízej a výnos znovu investuj podle postupu.", "Example planting plan from one run. Harvest as crops ripen and reinvest according to the plan.", "Beispielpflanzung aus einem Lauf. Reife Pflanzen ernten und den Erlös nach Plan reinvestieren.");
            card.append(heading, values, hint, list);
            results.append(card);
        });
    }

    async function train() {
        const id = ++runId;
        start.disabled = duration.disabled = true;
        results.replaceChildren();
        const policies = makePolicies();
        const trials = 6;
        status.textContent = "0 / " + policies.length * trials;
        try {
            const model = snapshot(Number(duration.value) * 60);
            const rows = [];
            for (const policy of policies) {
                const runs = [];
                for (let trial = 0; trial < trials; trial++) {
                    if (id !== runId) return;
                    runs.push(simulate(model, policy, 17431 + trial * 72451));
                    await new Promise(resolve => setTimeout(resolve, 0));
                }
                rows.push({
                    values: [0, 1, 2].map(index => runs.reduce((sum, run) => sum + run.values[index], 0) / trials),
                    levels: runs.reduce((sum, run) => sum + run.levels, 0) / trials,
                    steps: runs[0].steps
                });
                status.textContent = rows.length * trials + " / " + policies.length * trials;
            }
            if (id !== runId) return;
            showResults(rows);
            status.textContent = tr(
                `Hotovo · ${policies.length} postupů a ${policies.length * trials} pokusů. Výsledky jsou průměry po odečtení nákupů.`,
                `Done · ${policies.length} strategies and ${policies.length * trials} runs. Results show average gains after purchases.`,
                `Fertig · ${policies.length} Strategien und ${policies.length * trials} Läufe. Ergebnisse zeigen Durchschnittsgewinne nach Abzug der Einkäufe.`
            );
        } catch (error) {
            if (id !== runId) return;
            console.error(error);
            status.textContent = tr("Pokusy se nepodařilo dokončit.", "Training could not finish.", "Das Training konnte nicht abgeschlossen werden.");
        } finally {
            if (id === runId) start.disabled = duration.disabled = false;
        }
    }

    button.addEventListener("click", () => {
        if (!gardenPlaying || dialog.open) return;
        title.textContent = tr("Zahradní AI", "Garden AI", "Garten-KI");
        description.textContent = tr(
            "AI zkouší nákupy běžných semínek, sázení a průběžnou sklizeň na kopii tohoto pozemku. Odhad počítá se dvěma úkony za sekundu a vychází z aktuálních zásob a bonusů. Zahrnuje výnosy z úrody a XP za běžné akce.",
            "AI tests regular seed purchases, planting and harvesting on a copy of this plot. Estimates use two actions per second, your current stock and crop bonuses. They include harvest proceeds and XP from regular actions.",
            "Die KI testet den Kauf regulärer Samen, das Pflanzen und Ernten auf einer Kopie dieses Grundstücks. Die Schätzung nutzt zwei Aktionen pro Sekunde, aktuelle Vorräte und Ernteboni. Ernteerlöse und EP für reguläre Aktionen werden berücksichtigt."
        );
        document.getElementById("gardenAiDurationLabel").textContent = tr("Doba jednoho pokusu", "Time per run", "Dauer pro Lauf");
        document.getElementById("gardenAiClose").textContent = tr("Zavřít", "Close", "Schließen");
        start.textContent = tr("Spustit pokusy", "Start training", "Training starten");
        status.textContent = "";
        results.replaceChildren();
        const blocked = isCreativeMode() || game.gamemode === "adventure" ||
            [game.coins, game.gems, game.level].includes("Infinity");
        start.disabled = blocked;
        if (blocked) {
            status.textContent = tr("Pokusy jsou dostupné v herním světě s běžnými zůstatky.", "Training needs a playable world with finite balances.", "Das Training benötigt eine spielbare Welt mit endlichem Guthaben.");
        }
        dialog.showModal();
    });

    start.addEventListener("click", train);
    dialog.addEventListener("close", () => {
        runId++;
        start.disabled = duration.disabled = false;
        button.focus();
    });
    dialog.addEventListener("keydown", event => event.stopPropagation());
})();
