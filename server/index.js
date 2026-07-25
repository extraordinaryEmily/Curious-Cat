const express = require('express');
const { createServer } = require('http');
const { Server } = require('socket.io');
const { v4: uuidv4 } = require('uuid');

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  // Allow all origins in development so phones on the local network can connect.
  // In production, restrict this to your deployed origin.
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  },
  // Enable connection state recovery
  connectionStateRecovery: {
    maxDisconnectionDuration: 1000 * 60 * 10, // 10 minutes
  },
  // Socket.IO's defaults (25s ping interval + 20s ping timeout) mean a closed tab / lost
  // wifi connection can take up to ~45s to be detected as a real disconnect server-side.
  // Until then, the player's old entry in room.players still looks "active" -- which is
  // why quickly refreshing your own tab and rejoining could get "Name already taken"
  // against yourself. Tightened here so a dead connection is detected in ~15-18s instead,
  // which is still generous enough not to false-positive on normal phone wifi hiccups.
  pingInterval: 8000,
  pingTimeout: 8000
});

io.engine.on("connection_error", (err) => {
  console.log("[Server] Connection error:", err);
});

const rooms = new Map();

// Add a map to store player data
const playerData = new Map(); // stores player name and room code

// Add this to store original players for each room
const originalPlayers = new Map();

const MAX_PLAYERS = 8;
const MAX_NAME_LENGTH = 10;
const MAX_QUESTION_LENGTH = 80;  // keep at 80 for now

// Load default questions for auto-fill and "Give me a question"
const path = require('path');
let defaultQuestions = [
  'What is your favorite color?'
];
try {
  const dq = require(path.join(__dirname, '..', 'src', 'data', 'defaultQuestions.json'));
  if (Array.isArray(dq) && dq.length) defaultQuestions = dq;
} catch (err) {
  console.log('[Server] Could not load defaultQuestions.json, using fallback', err.message);
}

// Clears every timer that could be pending on a room before it's removed from `rooms`.
// Without this, a timer's setTimeout callback (submission auto-fill, voting finalize,
// guessing auto-skip, or auto-close) still fires on schedule even after `rooms.delete()` --
// the callback's closure holds the same room object by reference, so the object isn't
// actually freed, and it can still emit stale events into the (now orphaned) Socket.IO
// room to any client sockets that are still joined to it. This was a real bug: a host
// disconnecting mid-round would delete the room but leave e.g. the submission timer
// running, which would later fire, auto-fill defaults, and emit "voting_phase" to players
// for a room the server no longer tracks -- any action they then took would silently fail
// because rooms.get(roomCode) is undefined.
function clearAllRoomTimers(room) {
  if (!room) return;
  if (room.submissionTimer) { clearTimeout(room.submissionTimer); room.submissionTimer = null; room.submissionTimerEnd = null; }
  if (room.votingTimer) { clearTimeout(room.votingTimer); room.votingTimer = null; room.votingTimerEnd = null; }
  if (room.guessingTimer) { clearTimeout(room.guessingTimer); room.guessingTimer = null; room.guessingTimerEnd = null; }
  if (room.autoCloseTimer) { clearTimeout(room.autoCloseTimer); room.autoCloseTimer = null; }
}

io.on("connection", (socket) => {
  console.log(`[Server] New socket connection: ${socket.id}`);

  socket.on("error", (error) => {
    console.log("[Server] Socket error:", error);
  });

  socket.onAny((eventName, ...args) => {
    console.log(`[Server] Received event '${eventName}':`, args);
  });

  socket.on("store_player_data", ({ playerName, roomCode }) => {
    playerData.set(socket.id, { playerName, roomCode });
  });

  socket.on("attempt_reconnect", ({ playerName, roomCode }) => {
    // Validate player name
    if (!playerName || !playerName.trim()) {
        socket.emit("reconnect_failed", "Invalid player name");
        return;
    }
    
    if (playerName.length > MAX_NAME_LENGTH) {
        socket.emit("reconnect_failed", "Name must be 10 characters or less");
        return;
    }
    
    // Check if name contains numbers
    if (/\d/.test(playerName)) {
        socket.emit("reconnect_failed", "Name cannot contain numbers");
        return;
    }
    
    const room = rooms.get(roomCode);
    const playerScore = room?.scores[socket.id] || 0;
    console.log(`[Server] Reconnection attempt:`, { 
        playerName, 
        roomCode,
        score: playerScore,
        allScores: room?.scores // This will show all scores for debugging
    });
    
    if (!room) {
      socket.emit("reconnect_failed", "Room no longer exists");
      return;
    }

    // Check if player was in this room
    const existingPlayer = room.players.find(p => 
      p.name.toLowerCase() === playerName.toLowerCase()
    );

    if (!existingPlayer) {
      socket.emit("reconnect_failed", "Player not found in room");
      return;
    }

    // Update the player's new socket ID
    const oldSocketId = existingPlayer.id;
    existingPlayer.id = socket.id;
    room.scores[socket.id] = room.scores[oldSocketId] || 0;
    
    // Clean up old socket ID from scores if it exists. Use `!== undefined`, not a truthy
    // check -- a player reconnecting with a score of exactly 0 has a falsy score, so the
    // old truthy check silently left a `{ oldSocketId: 0 }` entry behind on every such
    // reconnect, which is why the scores map accumulated orphaned zero-score entries.
    if (oldSocketId !== socket.id && room.scores[oldSocketId] !== undefined) {
      delete room.scores[oldSocketId];
    }
    
    // Update targetPlayer socket ID if it matches the reconnecting player
    if (room.targetPlayer && room.targetPlayer.id === oldSocketId) {
      room.targetPlayer.id = socket.id;
      console.log(`[Server] Updated targetPlayer socket ID from ${oldSocketId} to ${socket.id}`);
    }
    
    // Update questions with new socket ID FIRST - check by authorName (case-insensitive) to handle reconnections
    // This must happen before checking hasSubmitted to ensure we catch duplicates
    room.questions.forEach(q => {
      if (q.authorId === oldSocketId ||
          (q.authorName && q.authorName.toLowerCase() === playerName.toLowerCase())) {
        q.authorId = socket.id;
        // Ensure authorName is set correctly
        if (!q.authorName || q.authorName.toLowerCase() !== playerName.toLowerCase()) {
          q.authorName = playerName;
        }
      }
    });
    // Keep the persistent (never-cleared-per-round) question registry in sync too, so the
    // end-of-game "most shown question" bonus lookup still resolves to the right author
    // even if that author reconnected after the question was submitted.
    if (room.allQuestionsById) {
      Object.values(room.allQuestionsById).forEach(q => {
        if (q.authorId === oldSocketId ||
            (q.authorName && q.authorName.toLowerCase() === playerName.toLowerCase())) {
          q.authorId = socket.id;
        }
      });
    }
    
    // Update votes map with new socket ID (votes are stored by socket ID)
    // IMPORTANT: Do this BEFORE checking hasVoted
    if (oldSocketId !== socket.id && room.votes[oldSocketId]) {
      room.votes[socket.id] = room.votes[oldSocketId];
      delete room.votes[oldSocketId];
      console.log(`[Server] Updated vote from old socket ${oldSocketId} to new socket ${socket.id}, vote: ${room.votes[socket.id]}`);
    }
    
    // Join the socket to the room
    socket.join(roomCode);
    
    // Store the player data again
    playerData.set(socket.id, { playerName, roomCode });

    // Check if player has already submitted a question for current round
    // If we're past the question phase, they've definitely submitted
    // If we're in question phase, check if their question exists (by player name, more reliable than socket ID)
    // IMPORTANT: Check AFTER updating questions array above
    let hasSubmitted = false;
    const normalizedPlayerName = playerName.toLowerCase().trim();
    
    console.log(`[Server] ===== RECONNECT HASSUBMITTED CHECK =====`);
    console.log(`[Server] Player: "${playerName}" (normalized: "${normalizedPlayerName}")`);
    console.log(`[Server] Current Phase: ${room.currentPhase}`);
    console.log(`[Server] Current Questions:`, room.questions.map(q => ({
      authorName: q.authorName || 'MISSING',
      normalizedAuthorName: q.authorName ? q.authorName.toLowerCase().trim() : 'MISSING',
      authorId: q.authorId,
      matches: q.authorName ? q.authorName.toLowerCase().trim() === normalizedPlayerName : false
    })));
    
    if (room.currentPhase === 'voting' || room.currentPhase === 'guessing') {
      hasSubmitted = true; // Past question phase means they submitted
      console.log(`[Server] Phase is ${room.currentPhase}, setting hasSubmitted = true`);
    } else if (room.currentPhase === 'question') {
      // Check by player name (case-insensitive) - this is more reliable than socket ID
      hasSubmitted = room.questions.some(q => {
        if (!q.authorName) return false;
        const normalizedAuthorName = q.authorName.toLowerCase().trim();
        const matches = normalizedAuthorName === normalizedPlayerName;
        if (matches) {
          console.log(`[Server] FOUND MATCH: Question by "${q.authorName}" matches player "${playerName}"`);
        }
        return matches;
      });
      console.log(`[Server] Final hasSubmitted value: ${hasSubmitted}`);
    }
    console.log(`[Server] ==========================================`);

    // Check if player has voted (for voting phase)
    // IMPORTANT: Check AFTER updating votes map above
    let hasVoted = false;
    if (room.currentPhase === 'voting') {
      // Check both new and old socket ID to be safe
      hasVoted = !!(room.votes[socket.id] || (oldSocketId !== socket.id && room.votes[oldSocketId]));
      console.log(`[Server] ===== VOTING PHASE RECONNECT CHECK =====`);
      console.log(`[Server] Player: ${playerName}, Socket: ${socket.id}, Old Socket: ${oldSocketId}`);
      console.log(`[Server] Votes map:`, room.votes);
      console.log(`[Server] Vote for new socket (${socket.id}):`, room.votes[socket.id]);
      console.log(`[Server] Vote for old socket (${oldSocketId}):`, oldSocketId !== socket.id ? room.votes[oldSocketId] : 'N/A');
      console.log(`[Server] Final hasVoted: ${hasVoted}`);
      console.log(`[Server] =========================================`);
    }
    
    // Prepare voting questions if in voting phase
    // Always send questions, even if player has already voted (needed for display)
    let votingQuestions = null;
    if (room.currentPhase === 'voting' && room.displayedQuestions && room.displayedQuestions.length > 0) {
      // Number questions first (based on display order), THEN filter out the reconnecting
      // player's own question -- this mirrors the live 'voting_phase' emit exactly, so a
      // reconnecting player sees the same "Question N" labels everyone else already has,
      // instead of the numbering resetting to 1 (a source of confusion when someone AFK's
      // out and back into the middle of a vote).
      votingQuestions = room.displayedQuestions
        .map((q, idx) => ({
          id: q.id,
          text: q.text,
          targetPlayer: q.targetPlayer,
          authorId: q.authorId,
          questionNumber: idx + 1
        }))
        .filter(q => q.authorId !== socket.id);
      console.log(`[Server] Sending voting questions to reconnected player:`, votingQuestions.length, 'questions (filtered from', room.displayedQuestions.length, 'total)');
    } else if (room.currentPhase === 'voting') {
      console.log(`[Server] WARNING: Voting phase but no displayedQuestions found!`);
    }
    
    // Prepare selectedQuestion with authorId for guessing phase
    let questionAuthorId = null;
    if (room.currentPhase === 'guessing' && room.selectedQuestion) {
      questionAuthorId = room.selectedQuestion.authorId;
      console.log(`[Server] Guessing phase - Question authorId: ${questionAuthorId}, Player socket: ${socket.id}`);
    }
    
    // Send current game state to reconnected player
    const reconnectData = {
      gameState: room.gameState,
      currentRound: room.currentRound,
      currentPhase: room.currentPhase,
      players: room.players,
      scores: room.scores,
      selectedQuestion: room.selectedQuestion,
      questionAuthorId: questionAuthorId, // Add authorId separately for easier access
      targetPlayer: room.targetPlayer,
      hasSubmitted: hasSubmitted,
      hasVoted: hasVoted,
      votingQuestions: votingQuestions,
      // Let a reconnecting player restart their countdown UI instead of showing no timer at all --
      // without this, a player who reconnects mid-countdown has no idea a deadline is approaching
      // and can get auto-skipped without warning.
      submissionEnd: room.currentPhase === 'question' ? (room.submissionTimerEnd || null) : null,
      votingEnd: room.currentPhase === 'voting' ? (room.votingTimerEnd || null) : null,
      guessingEnd: room.currentPhase === 'guessing' ? (room.guessingTimerEnd || null) : null
    };
    
    console.log(`[Server] Sending reconnect_success to ${playerName}:`, {
      ...reconnectData,
      hasSubmitted: reconnectData.hasSubmitted,
      hasVoted: reconnectData.hasVoted,
      votingQuestionsCount: votingQuestions ? votingQuestions.length : 0,
      players: reconnectData.players.map(p => ({ name: p.name, id: p.id })),
      scores: reconnectData.scores
    });
    
    socket.emit("reconnect_success", reconnectData);

    // Notify other players
    socket.to(roomCode).emit("player_reconnected", {
      playerName,
      players: room.players
    });
  });

  socket.on("create_room", () => {
    console.log(`[Server] Create room request from socket: ${socket.id}`);
    
    const roomCode = generateRoomCode();
    console.log(`[Server] Generated room code: ${roomCode}`);
    
    const newRoom = {
      host: socket.id,
      players: [],
      gameState: "waiting",
      numberOfRounds: null, // Will be set when game starts
      currentRound: 0,
      currentPhase: "waiting",
      questions: [],
      votes: {},
      scores: {},
      selectedPlayer: null,
      displayedQuestions: [],
      // timers and stats
      submissionTimer: null,
      submissionTimerEnd: null,
      votingTimer: null,
      votingTimerEnd: null,
      questionLengths: {}, // { authorId: { totalLength, count } }
      snoopCounts: {}, // { playerId: count }
      displayedQuestionOccurrences: {}, // { questionId: count }
      // Unlike room.questions/room.displayedQuestions (both cleared every round),
      // this persists for the whole game so end-of-game bonuses (e.g. "most shown question")
      // can still look up a question's author even if it was displayed in an earlier round.
      allQuestionsById: {}, // { questionId: { id, text, authorId, authorName, round } }
      guessingTimer: null,
      guessingTimerEnd: null,
      autoCloseTimer: null
    };
    
    rooms.set(roomCode, newRoom);
    socket.join(roomCode);
    console.log(`[Server] Room created: ${roomCode} (numberOfRounds will be set on start)`);
    console.log(`[Server] Host ID: ${socket.id}`);
    socket.emit("room_created", roomCode);
  });

  socket.on("join_room", ({ roomCode, playerName }) => {
    console.log('\n[Server] === JOIN ROOM ===');
    console.log('[Server] Join attempt:', { roomCode, playerName, socketId: socket.id });
    
    if (!roomCode) {
        socket.emit("join_error", "Room code is required");
        return;
    }

    // Validate player name
    if (!playerName || !playerName.trim()) {
        socket.emit("join_error", "Please enter your name");
        return;
    }
    
    if (playerName.length > MAX_NAME_LENGTH) {
        socket.emit("join_error", "Name must be 10 characters or less");
        return;
    }
    
    // Check if name contains numbers
    if (/\d/.test(playerName)) {
        socket.emit("join_error", "Name cannot contain numbers");
        return;
    }

    const room = rooms.get(roomCode);
    if (!room) {
        socket.emit("join_error", "Room not found");
        return;
    }

    // Check for reconnection attempt FIRST (before checking game state)
    // This allows disconnected players to reconnect even if game has started
    const disconnectedPlayer = room.players.find(p => 
        p.name.toLowerCase() === playerName.toLowerCase() && p.disconnected
    );

    // Prevent NEW players from joining after game has started
    // Only allow reconnections
    if (room.gameState !== "waiting" && !disconnectedPlayer) {
        socket.emit("join_error", "Game has already started. New players cannot join.");
        return;
    }

    // Count active players
    const activePlayers = room.players.filter(p => !p.disconnected);
    console.log('[Server] Active players:', activePlayers.length);

    // Check for duplicate names (excluding disconnected players)
    // This prevents duplicate names among active players
    const duplicateName = activePlayers.some(p => 
        p.name.toLowerCase() === playerName.toLowerCase() && !p.disconnected
    );

    if (duplicateName) {
        socket.emit("join_error", "Name already taken");
        return;
    }

    // Enforce player limit
    if (activePlayers.length >= MAX_PLAYERS && !disconnectedPlayer) {
        socket.emit("join_error", "Room is full (max 8 players)");
        return;
    }

    if (disconnectedPlayer) {
        // Handle reconnection
        disconnectedPlayer.id = socket.id;
        disconnectedPlayer.disconnected = false;
        socket.join(roomCode);
        playerData.set(socket.id, { playerName, roomCode });
        io.to(roomCode).emit("player_joined", { players: room.players });
        socket.emit("join_success");
        return;
    }

    // Handle new player join
    try {
        socket.join(roomCode);
        const player = {
            id: socket.id,
            name: playerName,
            score: 0,
            disconnected: false
        };
        
        room.players.push(player);
        room.scores[socket.id] = 0;
        playerData.set(socket.id, { playerName, roomCode });
        
        io.to(roomCode).emit("player_joined", { players: room.players });
        socket.emit("join_success");
    } catch (error) {
        console.error('[Server] Error joining room:', error);
        socket.emit("join_error", "Failed to join room");
    }
  });

  socket.on("start_game", ({ roomCode, numberOfRounds }) => {
    console.log('\n[Server] === START GAME EVENT ===');
    console.log('[Server] Start game request:', { roomCode, numberOfRounds, socketId: socket.id });
    
    const room = rooms.get(roomCode);
    if (!room) {
        console.log('[Server] Room not found:', roomCode);
        return;
    }
    
    if (socket.id !== room.host) {
        console.log('[Server] Unauthorized start attempt:', {
            attemptingSocket: socket.id,
            hostSocket: room.host
        });
        return;
    }

    // Validate and set numberOfRounds
    if (!numberOfRounds || numberOfRounds < 3 || numberOfRounds > 20) {
        console.log('[Server] Invalid numberOfRounds:', numberOfRounds);
        socket.emit("start_game_error", "Number of rounds must be between 3 and 20");
        return;
    }

    try {
        console.log('[Server] Pre-start game state:', {
            roomCode,
            currentPlayers: room.players,
            gameState: room.gameState,
            numberOfRounds: numberOfRounds
        });

        // Update numberOfRounds before starting
        room.numberOfRounds = numberOfRounds;

        // Store original players BEFORE changing game state
        const origPlayers = JSON.parse(JSON.stringify(room.players));
        originalPlayers.set(roomCode, origPlayers);

        console.log('[Server] Stored original players:', {
            roomCode,
            players: origPlayers
        });

        // Update game state
        room.gameState = "playing";
        room.currentRound = 1;
        room.currentPhase = "question";

        // Randomly select first target player
        room.targetPlayer = room.players[Math.floor(Math.random() * room.players.length)];

        console.log('[Server] Post-start game state:', {
            roomCode,
            gameState: room.gameState,
            totalRounds: room.numberOfRounds,
            currentRound: room.currentRound,
            players: room.players.map(p => ({ name: p.name, id: p.id })),
            targetPlayer: room.targetPlayer,
            initialScores: room.scores
        });

        io.to(roomCode).emit("game_started", {
            round: room.currentRound,
            targetPlayer: room.targetPlayer
        });

        console.log(`[Server] ✓ Game started: ${room.players.length} players, ${room.numberOfRounds} rounds total`);
    } catch (error) {
        console.error('[Server] Error in start_game:', error);
    }
  });

  socket.on("submit_question", ({ roomCode, question, targetPlayer, targetPlayerName: targetPlayerNameInput, authorId, isDefault }) => {
    // Add length validation
    if (typeof question !== 'string' || question.length > MAX_QUESTION_LENGTH) {
      socket.emit("question_error", "Question must be 80 characters or less");
      return;
    }
    // Reject empty/whitespace-only questions so a broken client can't persist a blank one
    if (!question.trim()) {
      socket.emit("question_error", "Question cannot be empty");
      return;
    }

    const room = rooms.get(roomCode);
    console.log(`[Server] ===== SUBMIT_QUESTION EVENT =====`);
    console.log(`[Server] Room exists: ${!!room}, Phase: ${room?.currentPhase}`);
    
    if (room && room.currentPhase === "question") {
      // Find player by socket ID first
      let playerName = room.players.find(p => p.id === socket.id)?.name;
      console.log(`[Server] Initial playerName lookup by socket ID ${socket.id}: ${playerName || 'NOT FOUND'}`);
      
      // If player not found by socket ID, try to find by checking if this socket just reconnected
      // This handles race condition where submit_question arrives before attempt_reconnect completes
      if (!playerName) {
        // Check if there's a player data entry for this socket
        const playerDataEntry = playerData.get(socket.id);
        if (playerDataEntry) {
          // Find player by name from playerData
          const playerByName = room.players.find(p => 
            p.name.toLowerCase() === playerDataEntry.playerName.toLowerCase()
          );
          if (playerByName) {
            // Update the player's socket ID immediately
            playerByName.id = socket.id;
            playerName = playerByName.name;
            console.log(`[Server] Updated player socket ID during submit_question: ${playerName} -> ${socket.id}`);
          }
        }
      }
      
      if (!playerName) {
        console.log(`[Server] Player not found for socket ${socket.id} in room ${roomCode}`);
        socket.emit("question_error", "Player not found in room");
        return;
      }
      
      // Resolve target player by NAME first (stable across reconnects), falling back to the
      // legacy socket-id lookup only for older clients. Resolving by a cached socket id is what
      // caused questions to be stored/broadcast with targetPlayer: undefined whenever the target
      // had reconnected (and gotten a new id) between rendering the dropdown and this submission.
      const targetPlayerName = targetPlayerNameInput
        ? room.players.find(p => p.name.toLowerCase() === targetPlayerNameInput.toLowerCase())?.name
        : room.players.find(p => p.id === targetPlayer)?.name;

      if (!targetPlayerName) {
        console.log(`[Server] submit_question: could not resolve target player`, { targetPlayer, targetPlayerNameInput, roomPlayers: room.players.map(p => p.name) });
        socket.emit("question_error", "Selected player is no longer in the room. Please pick another player.");
        return;
      }

      // CRITICAL: Check if this player has already submitted a question for this round
      // Check by player name (case-insensitive) to handle reconnections
      // Update any questions with matching authorName to use current socket ID
      const normalizedPlayerName = playerName.toLowerCase().trim();
      let alreadySubmitted = false;
      
      for (const q of room.questions) {
        if (q.authorName) {
          const normalizedAuthorName = q.authorName.toLowerCase().trim();
          if (normalizedAuthorName === normalizedPlayerName) {
            // Found a question by this player - update socket ID and mark as duplicate
            q.authorId = socket.id;
            alreadySubmitted = true;
            break;
          }
        }
      }
      
      console.log(`[Server] ===== DUPLICATE CHECK =====`);
      console.log(`[Server] Player: "${playerName}" (normalized: "${normalizedPlayerName}")`);
      console.log(`[Server] Socket ID: ${socket.id}`);
      console.log(`[Server] Already Submitted: ${alreadySubmitted}`);
      console.log(`[Server] Questions in room:`, room.questions.map(q => ({
        authorName: q.authorName || 'MISSING',
        normalizedAuthorName: q.authorName ? q.authorName.toLowerCase().trim() : 'MISSING',
        authorId: q.authorId,
        text: q.text ? q.text.substring(0, 30) + '...' : 'MISSING'
      })));
      console.log(`[Server] ==========================`);
      
      if (alreadySubmitted) {
        console.log(`[Server] *** REJECTING DUPLICATE SUBMISSION ***`);
        socket.emit("question_error", "You have already submitted a question for this round");
        return;
      }
      
      // Debug log 1: Initial receipt of question
      console.log('=== Question Submission Debug ===');
      console.log('1. Received data:', {
        socketId: socket.id,
        authorId,
        question,
        targetPlayer,
        playerName
      });

      // Create the question object
      const newQuestion = {
        id: uuidv4(),
        text: question,
        authorId: socket.id,  // Ensure we're setting authorId here
        authorName: playerName,
        targetPlayer: targetPlayerName,
        isDefault: !!isDefault,
        round: room.currentRound
      };
      
      // Debug log 2: Question object creation
      console.log('2. Created question object:', newQuestion);

      room.questions.push(newQuestion);
      // Also record it in the persistent per-game registry (never cleared per-round) so
      // end-of-game bonus lookups can still find a question's author in a later round.
      room.allQuestionsById[newQuestion.id] = newQuestion;

      // Work only with questions for the current round to avoid counting stale ones
      const currentRoundQuestionsBefore = room.questions.filter(q => q.round === room.currentRound);

      // If there was a submission timer running, cancel it because we now have a new submission
      if (room.submissionTimer && currentRoundQuestionsBefore.length === room.players.length) {
        clearTimeout(room.submissionTimer);
        room.submissionTimer = null;
        room.submissionTimerEnd = null;
        io.to(roomCode).emit('submission_countdown_canceled');
      }

      // Track question lengths for bonuses
      try {
        const len = (question || '').trim().length;
        room.questionLengths[socket.id] = room.questionLengths[socket.id] || { totalLength: 0, count: 0 };
        room.questionLengths[socket.id].totalLength += len;
        room.questionLengths[socket.id].count += 1;
      } catch (err) {
        console.log('[Server] Error tracking question length', err.message);
      }

      // If we reached half of players and no submission timer, start 60s countdown
      const half = Math.ceil(room.players.length / 2);
  if (currentRoundQuestionsBefore.length >= half && !room.submissionTimer && room.currentPhase === 'question') {
        const end = Date.now() + 60000; // 60s
        room.submissionTimerEnd = end;
        io.to(roomCode).emit('submission_countdown_started', { endTime: end });
        room.submissionTimer = setTimeout(() => {
          // Auto-fill missing players with default questions for the current round
          // If the room has already moved past QUESTION phase, abort to avoid re-entering voting
          if (!room || room.currentPhase !== 'question') {
            console.log(`[Server] submissionTimer fired but room ${roomCode} is in phase ${room ? room.currentPhase : 'UNKNOWN'}, aborting auto-fill.`);
            room.submissionTimer = null;
            room.submissionTimerEnd = null;
            return;
          }

          const missingPlayers = room.players.filter(p => !room.questions.some(q => q.authorId === p.id && q.round === room.currentRound));
          missingPlayers.forEach(p => {
            const dq = defaultQuestions[Math.floor(Math.random() * defaultQuestions.length)];
            const randomTarget = room.players.filter(pp => pp.id !== p.id)[Math.floor(Math.random() * Math.max(1, room.players.length - 1))];
            const dqObj = {
              id: uuidv4(),
              text: dq,
              authorId: p.id,
              authorName: p.name,
              targetPlayer: randomTarget ? randomTarget.name : null,
              isDefault: true,
              round: room.currentRound
            };
            room.questions.push(dqObj);
            room.allQuestionsById[dqObj.id] = dqObj;
            // track length
            room.questionLengths[p.id] = room.questionLengths[p.id] || { totalLength: 0, count: 0 };
            room.questionLengths[p.id].totalLength += (dq || '').trim().length;
            room.questionLengths[p.id].count += 1;
            io.to(roomCode).emit('question_submitted', { playerName: p.name, autoFilled: true });
          });

          room.submissionTimer = null;
          room.submissionTimerEnd = null;

          // proceed to voting if all questions for current round are present AND we're still in question phase
          const currentRoundQuestionsAfter = room.questions.filter(q => q.round === room.currentRound);
          if (room.currentPhase === 'question' && currentRoundQuestionsAfter.length === room.players.length) {
            room.currentPhase = 'voting';
            // Clear any lingering submission timer just in case (we're already inside it)
            if (room.submissionTimer) {
              clearTimeout(room.submissionTimer);
              room.submissionTimer = null;
              room.submissionTimerEnd = null;
            }
            let questionsToDisplay = currentRoundQuestionsAfter;
            if (questionsToDisplay.length > 6) {
              questionsToDisplay = questionsToDisplay
                .sort(() => Math.random() - 0.5)
                .slice(0, 6);
            }
            room.displayedQuestions = questionsToDisplay;
            // increment displayed occurrences
            questionsToDisplay.forEach(q => {
              room.displayedQuestionOccurrences[q.id] = (room.displayedQuestionOccurrences[q.id] || 0) + 1;
            });
            // Prepare questions with consistent numbering based on display order
            const questionsWithNumbers = questionsToDisplay.map((q, idx) => ({
              id: q.id,
              text: q.text,
              targetPlayer: q.targetPlayer,
              authorId: q.authorId,
              questionNumber: idx + 1
            }));
            // start voting timer (60s)
            const votingEnd = Date.now() + 60000;
            room.votingTimerEnd = votingEnd;
            // Send all questions to Host for display
            io.to(room.host).emit('voting_phase', { questions: questionsWithNumbers, votingEnd });
            // Send per-player filtered voting payload so players do not see their own question
            room.players.forEach(p => {
              const filtered = questionsWithNumbers.filter(q => q.authorId !== p.id);
              io.to(p.id).emit('voting_phase', { questions: filtered, votingEnd });
            });
            room.votingTimer = setTimeout(() => finalizeVoting(roomCode), 60000);
          }
        }, 60000);
      }

      // Debug log 3: After adding to room.questions
      console.log('3. Room questions array:', room.questions);

      io.to(roomCode).emit("question_submitted", { playerName });

  // Use only questions from the current round to decide whether to progress
  const currentRoundQuestions = room.questions.filter(q => q.round === room.currentRound);
  // Only progress to voting if we're still in the QUESTION phase for this room
  if (room.currentPhase === 'question' && currentRoundQuestions.length === room.players.length) {
        room.currentPhase = "voting";

        // If a submission timer exists for this round, cancel it - we've progressed to voting
        if (room.submissionTimer) {
          clearTimeout(room.submissionTimer);
          room.submissionTimer = null;
          room.submissionTimerEnd = null;
        }

        let questionsToDisplay = currentRoundQuestions;
        if (questionsToDisplay.length > 6) {
          questionsToDisplay = questionsToDisplay
            .sort(() => Math.random() - 0.5)
            .slice(0, 6);
        }

        room.displayedQuestions = questionsToDisplay;

        // increment displayed occurrences for bonus tracking
        questionsToDisplay.forEach(q => {
          room.displayedQuestionOccurrences[q.id] = (room.displayedQuestionOccurrences[q.id] || 0) + 1;
        });

        // Prepare questions with consistent numbering based on display order
        const questionsWithNumbers = questionsToDisplay.map((q, idx) => ({
          id: q.id,
          text: q.text,
          targetPlayer: q.targetPlayer,
          authorId: q.authorId,
          questionNumber: idx + 1
        }));

        // Start voting timer (60s)
        const votingEnd = Date.now() + 60000;
        room.votingTimerEnd = votingEnd;
        room.votingTimer = setTimeout(() => finalizeVoting(roomCode), 60000);

        // Send all questions to Host for display (Host ID stored in room.host)
        io.to(room.host).emit('voting_phase', { questions: questionsWithNumbers, votingEnd });

        // Emit per-player filtered voting payload so each player does not receive their own question
        room.players.forEach(p => {
          const filtered = questionsWithNumbers.filter(q => q.authorId !== p.id);
          io.to(p.id).emit('voting_phase', { questions: filtered, votingEnd });
        });
      }
    }
  });

  // Client may request a filtered voting payload (exclude their own question)
  socket.on("voting_phase", ({ roomCode, questions }) => {
    const room = rooms.get(roomCode);
    if (room && Array.isArray(questions)) {
      // Filter out the player's own question before sending
      const filteredQuestions = questions.filter(q => q.authorId !== socket.id).map(q => ({ id: q.id, text: q.text, targetPlayer: q.targetPlayer }));
      socket.emit("voting_phase", { questions: filteredQuestions });
    }
  });

  socket.on("submit_vote", ({ roomCode, questionId }) => {
    const room = rooms.get(roomCode);
    if (room && room.currentPhase === "voting") {
      // First check if this is the player's own question
      const isOwnQuestion = room.questions.find(q => q.id === questionId && q.authorId === socket.id);
      if (isOwnQuestion) {
        console.log(`[Server] Player ${socket.id} attempted to vote for their own question in ${roomCode}`);
        socket.emit('vote_error', 'You cannot vote for your own question');
        return;
      }
      
      // Check if player already voted
      if (room.votes[socket.id]) {
        console.log(`[Server] Player ${socket.id} attempted to vote twice in ${roomCode}`);
        socket.emit('vote_error', 'You have already voted');
        return;
      }

      room.votes[socket.id] = questionId;

      // Find the author of the voted question
      const votedQuestion = room.questions.find(q => q.id === questionId);
      if (votedQuestion) {
        // If the voted question was a default question, do NOT award +1 at vote time.
        if (!votedQuestion.isDefault) {
          room.scores[votedQuestion.authorId] = (room.scores[votedQuestion.authorId] || 0) + 1;
          const votedAuthor = room.players.find(p => p.id === votedQuestion.authorId);
          console.log(`[Server] 📊 Vote awarded: "${votedAuthor?.name}" received +1 point (question votes)`);

          // Update player scores immediately
          room.players = room.players.map(player => ({
            ...player,
            score: room.scores[player.id] || 0
          }));
        }

        // Emit updated votes count and current players scores (scores may not include default-vote points yet)
        io.to(roomCode).emit("vote_received", { 
          votesCount: Object.keys(room.votes).length,
          players: room.players 
        });
      }

      // If all votes in or voting timer will finalize, finalize now
      if (Object.keys(room.votes).length === room.players.length) {
        // Clear any voting timer
        if (room.votingTimer) {
          clearTimeout(room.votingTimer);
          room.votingTimer = null;
          room.votingTimerEnd = null;
        }
        finalizeVoting(roomCode);
      }
    }
  });

  // Finalize voting (can be called by vote count or timer)
  function finalizeVoting(roomCode) {
    const room = rooms.get(roomCode);
    if (!room || room.currentPhase !== 'voting') return;

    // Count votes and find winning question(s)
    const voteCount = {};
    Object.values(room.votes).forEach(id => {
      voteCount[id] = (voteCount[id] || 0) + 1;
    });

    // if there are no votes at all, pick a random displayed question
    let randomWinningId;
    if (Object.keys(voteCount).length === 0) {
      const pool = room.displayedQuestions.length ? room.displayedQuestions : room.questions;
      randomWinningId = pool[Math.floor(Math.random() * pool.length)].id;
    } else {
      const maxVotes = Math.max(...Object.values(voteCount));
      const winningQuestionIds = Object.entries(voteCount)
        .filter(([, votes]) => votes === maxVotes)
        .map(([id]) => id);
      randomWinningId = winningQuestionIds[Math.floor(Math.random() * winningQuestionIds.length)];
    }

    room.selectedQuestion = room.questions.find(q => q.id === randomWinningId);
    room.currentPhase = 'guessing';

    // Clear any voting timers/state now that we've moved into guessing
    if (room.votingTimer) {
      clearTimeout(room.votingTimer);
      room.votingTimer = null;
      room.votingTimerEnd = null;
    }
    // Also clear any pending submission timer so it cannot re-trigger later
    if (room.submissionTimer) {
      clearTimeout(room.submissionTimer);
      room.submissionTimer = null;
      room.submissionTimerEnd = null;
    }
    // Clear recorded votes to avoid carry-over if voting is accidentally re-emitted
    room.votes = {};

    // If the winning question was a default question, award its author the votes now
    const winningQ = room.selectedQuestion;
    if (winningQ && winningQ.isDefault) {
      const votesForWinning = voteCount[winningQ.id] || 0;
      if (votesForWinning > 0) {
        room.scores[winningQ.authorId] = (room.scores[winningQ.authorId] || 0) + votesForWinning;
        room.players = room.players.map(player => ({
          ...player,
          score: room.scores[player.id] || 0
        }));
        const defaultAuthor = room.players.find(p => p.id === winningQ.authorId);
        console.log(`[Server] 📊 Default question votes: "${defaultAuthor?.name}" received +${votesForWinning} points`);
      }
    }

    // Find the full player object for target
    const targetPlayerObj = room.players.find(p => p.name === room.selectedQuestion.targetPlayer);

    io.to(roomCode).emit('guessing_phase', {
      question: room.selectedQuestion.text,
      targetPlayer: targetPlayerObj,
      authorId: room.selectedQuestion.authorId
    });

    // AFK safety net: submission and voting phases already auto-advance after 60s, but
    // the guessing/snoop phase previously had NO timeout at all -- if the target player
    // (the one who has to answer/guess) stepped away, the round hung forever for everyone
    // else in the room. Auto-skip after 45s of no action, same as if they'd pressed "Pass".
    if (room.guessingTimer) {
      clearTimeout(room.guessingTimer);
    }
    const guessingEnd = Date.now() + 45000;
    room.guessingTimerEnd = guessingEnd;
    io.to(roomCode).emit('guessing_countdown_started', { endTime: guessingEnd });
    room.guessingTimer = setTimeout(() => {
      const currentRoom = rooms.get(roomCode);
      if (!currentRoom || currentRoom.currentPhase !== 'guessing') return;
      console.log(`[Server] ⏱️ Guessing phase timed out (AFK target player) in room ${roomCode}, auto-skipping`);
      currentRoom.guessingTimer = null;
      currentRoom.guessingTimerEnd = null;
      io.to(roomCode).emit('player_choice', { choice: 'skip' });
      advanceRoundOrEndGame(roomCode);
    }, 45000);
  }

  // Shared by make_guess, skip_guess, and the AFK guessing-phase timeout above so that
  // "how a round ends" and "how the game ends" (bonuses + auto-close timer) only live in
  // one place. Previously bonuses/auto-close were only wired up on the skip_guess path,
  // so a game that ended via a normal guess never got bonuses applied and its room never
  // auto-closed (a real memory leak on a long-running server).
  function advanceRoundOrEndGame(roomCode, roundResultPayload) {
    const room = rooms.get(roomCode);
    if (!room) return;

    if (room.guessingTimer) {
      clearTimeout(room.guessingTimer);
      room.guessingTimer = null;
      room.guessingTimerEnd = null;
    }

    if (room.currentRound >= room.numberOfRounds) {
      room.gameState = "finished";

      // Compute and apply end-of-game bonuses
      const bonusResults = computeEndGameBonuses(room);
      bonusResults.forEach(b => {
        room.scores[b.playerId] = (room.scores[b.playerId] || 0) + b.amount;
      });
      room.players = room.players.map(player => ({ ...player, score: room.scores[player.id] || 0 }));

      const winner = room.players.reduce((prev, current) => (prev.score > current.score) ? prev : current);
      console.log(`[Server] 🏆 GAME OVER! Final scores:`);
      room.players.sort((a, b) => b.score - a.score).forEach((p, idx) => {
        console.log(`[Server]    #${idx + 1}: "${p.name}" - ${p.score} points`);
      });
      console.log(`[Server] 🥇 Winner: "${winner.name}" with ${winner.score} points`);

      io.to(roomCode).emit("game_ended", {
        players: room.players,
        finalScores: room.scores,
        bonuses: bonusResults
      });

      // Auto-close room after 5 minutes. Clear any pre-existing timer first in case this
      // function somehow runs twice for the same room.
      if (room.autoCloseTimer) clearTimeout(room.autoCloseTimer);
      room.autoCloseTimer = setTimeout(() => {
        io.to(roomCode).emit('room_closed', 'Room closed due to inactivity');
        rooms.delete(roomCode);
      }, 5 * 60 * 1000);
    } else {
      if (roundResultPayload) {
        io.to(roomCode).emit("round_results", roundResultPayload);
      }

      room.currentRound++;
      room.currentPhase = "question";

      // Clear round data
      room.questions = [];
      room.votes = {};
      room.selectedQuestion = null;
      room.displayedQuestions = [];
      room.targetPlayer = room.players[Math.floor(Math.random() * room.players.length)];

      io.to(roomCode).emit("new_round", {
        round: room.currentRound,
        targetPlayer: room.targetPlayer
      });
    }
  }

  socket.on("make_guess", ({ roomCode, guessedPlayerId }) => {
    console.log('=== Make Guess Debug ===');
    const room = rooms.get(roomCode);
    
    if (!room || room.currentPhase !== 'guessing' || !room.selectedQuestion) {
        console.log('Error: Invalid game state for guessing');
        return;
    }

    // Store necessary data before any modifications
    const questionData = {
        authorId: room.selectedQuestion.authorId,
        text: room.selectedQuestion.text,
        isDefault: room.selectedQuestion.isDefault || false
    };

    const correct = guessedPlayerId === questionData.authorId;
    console.log('Guess result:', { correct, guessedPlayerId, authorId: questionData.authorId });

    // Immediately emit the guess result
    io.to(roomCode).emit("guess_result", { correct });

    // Wait before transitioning to next round
    setTimeout(() => {
        // Make sure room still exists after timeout
        const updatedRoom = rooms.get(roomCode);
        if (!updatedRoom) {
            console.log('Error: Room no longer exists after timeout');
            return;
        }

        // Update scores based on guess result
    if (correct) {
      // Answerer gets 5 points for correct guess
      updatedRoom.scores[socket.id] = (updatedRoom.scores[socket.id] || 0) + 5;
      // track snoop count
      updatedRoom.snoopCounts[socket.id] = (updatedRoom.snoopCounts[socket.id] || 0) + 1;
      const guesser = updatedRoom.players.find(p => p.id === socket.id);
      console.log(`[Server] ✓ Correct guess! "${guesser?.name}" received +5 points (correct answer)`);
    } else {
      // Question author gets 3 points if answerer guesses wrong (competitive)
      // BUT: If the question was a default question, the author does NOT get points
      if (!questionData.isDefault) {
        updatedRoom.scores[questionData.authorId] = (updatedRoom.scores[questionData.authorId] || 0) + 3;
        const author = updatedRoom.players.find(p => p.id === questionData.authorId);
        console.log(`[Server] ✗ Wrong guess: "${author?.name}" received +3 points (defended question)`);
      } else {
        const author = updatedRoom.players.find(p => p.id === questionData.authorId);
        console.log(`[Server] ✗ Wrong guess: "${author?.name}" did NOT receive points (default question)`);
      }
      // track snoop attempt
      updatedRoom.snoopCounts[socket.id] = (updatedRoom.snoopCounts[socket.id] || 0) + 1;
    }

        // Update player scores
        updatedRoom.players = updatedRoom.players.map(player => ({
            ...player,
            score: updatedRoom.scores[player.id] || 0
        }));

        // Log round end scores
        console.log(`[Server] 📈 Round ${updatedRoom.currentRound} scores:`,
          updatedRoom.players.map(p => ({ name: p.name, score: p.score }))
        );

        // Advance to the next round, or end the game (bonuses + auto-close timer) --
        // shared with skip_guess and the AFK guessing-timeout so both "the game ended via
        // a real guess" and "the game ended via a skip" get bonuses/auto-close consistently.
        advanceRoundOrEndGame(roomCode, {
            correct,
            authorId: questionData.authorId,
            players: updatedRoom.players
        });
    }, 7000);
  });

  socket.on("skip_guess", ({ roomCode }) => {
    const room = rooms.get(roomCode);
    if (room && room.currentPhase === "guessing") {
      const skippingPlayer = room.players.find(p => p.id === socket.id);
      console.log(`[Server] ⏭️  "${skippingPlayer?.name}" skipped guessing`);
      // No points awarded for skipping
      io.to(roomCode).emit("player_choice", { choice: 'skip' });
      
      // Wait a bit before starting next round
      setTimeout(() => {
        // No round_results payload on skip -- matches prior behavior (skip never sent one).
        advanceRoundOrEndGame(roomCode);
      }, 7000);
    }
  });

  // Helper: compute end of game bonuses
  function computeEndGameBonuses(room) {
    const results = [];
    // 1) Longest average question length (+3)
    const avgLengths = Object.entries(room.questionLengths || {}).map(([playerId, v]) => ({ playerId, avg: v.count ? v.totalLength / v.count : 0 }));
    if (avgLengths.length) {
      const maxAvg = Math.max(...avgLengths.map(p => p.avg));
      const winners = avgLengths.filter(p => p.avg === maxAvg);
      if (winners.length === 1) results.push({ type: 'longest_avg_question', playerId: winners[0].playerId, amount: 3 });
    }

    // 2) Most snoops (+3) - unique winner only
    const snoops = Object.entries(room.snoopCounts || {}).map(([playerId, count]) => ({ playerId, count }));
    if (snoops.length) {
      const maxS = Math.max(...snoops.map(s => s.count));
      const winners = snoops.filter(s => s.count === maxS);
      if (winners.length === 1) results.push({ type: 'most_snoops', playerId: winners[0].playerId, amount: 3 });
    }

    // 3) Question shown the most (+4) - unique winner only
    const occ = room.displayedQuestionOccurrences || {};
    const occEntries = Object.entries(occ).map(([qid, count]) => ({ qid, count }));
    if (occEntries.length) {
      const maxOcc = Math.max(...occEntries.map(o => o.count));
      const winners = occEntries.filter(o => o.count === maxOcc);
      if (winners.length === 1) {
        const qid = winners[0].qid;
        // Look up in the persistent per-game registry, NOT room.questions -- that array is
        // reset to [] at the start of every round, so after round 2+ it would only ever
        // contain the final round's questions and this bonus would silently stop resolving
        // for any question shown most that was actually asked in an earlier round.
        const q = (room.allQuestionsById && room.allQuestionsById[qid]) || {};
        if (q.authorId) results.push({ type: 'most_shown_question', playerId: q.authorId, amount: 4, questionId: qid });
      }
    }

    return results;
  }

  socket.on('player_choice', ({ roomCode, choice }) => {
    console.log('Player choice received:', choice); // Debug log
    io.to(roomCode).emit('player_choice', { choice });
  });

  // Handle disconnections
  socket.on("disconnect", () => {
    const playerInfo = playerData.get(socket.id);
    if (playerInfo) {
      const { roomCode } = playerInfo;
      const room = rooms.get(roomCode);
      
      if (room) {
        if (room.host === socket.id) {
          io.to(roomCode).emit("game_ended", "Host disconnected");
          clearAllRoomTimers(room);
          rooms.delete(roomCode);
          originalPlayers.delete(roomCode); // Clean up original players data
          console.log(`Room ${roomCode} deleted - host disconnected`);
        } else {
          // Mark player as disconnected but don't remove them
          const player = room.players.find(p => p.id === socket.id);
          if (player) {
            player.disconnected = true;
            io.to(roomCode).emit("player_disconnected", {
              playerName: player.name,
              players: room.players
            });
          }
        }
      }
    }
    // This socket id is now dead -- stop tracking it so playerData doesn't grow forever
    // and so a later rapid-reconnect can't accidentally read a stale entry for this id.
    playerData.delete(socket.id);
  });

  // Add a debug endpoint to check room state
  socket.on("debug_room_state", ({ roomCode }) => {
    const room = rooms.get(roomCode);
    const origPlayers = originalPlayers.get(roomCode);
    
    console.log('\n[Server] === ROOM STATE DEBUG ===');
    console.log({
        roomExists: !!room,
        gameState: room?.gameState,
        currentPlayers: room?.players,
        originalPlayers: origPlayers,
        currentRound: room?.currentRound,
        currentPhase: room?.currentPhase
    });
  });
});

function generateRoomCode() {
  // Generate a 4-letter room code (A-Z) to keep codes short and easy to type on phones
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += letters.charAt(Math.floor(Math.random() * letters.length));
  }
  return code;
}

const PORT = process.env.PORT || 3000;
// Listen on 0.0.0.0 to accept connections from all network interfaces
// This allows phones and other devices on the local network to connect
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Server accessible at:`);
  console.log(`  - http://localhost:${PORT}`);
  console.log(`  - http://127.0.0.1:${PORT}`);
  // Try to get the local network IP (this might not work on all systems)
  const os = require('os');
  const networkInterfaces = os.networkInterfaces();
  Object.keys(networkInterfaces).forEach((interfaceName) => {
    networkInterfaces[interfaceName].forEach((iface) => {
      if (iface.family === 'IPv4' && !iface.internal) {
        console.log(`  - http://${iface.address}:${PORT}`);
      }
    });
  });
});
