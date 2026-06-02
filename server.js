const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
});

// Serve static files
app.use(express.static(path.join(__dirname)));

// Room storage
const rooms = new Map();

// Generate unique room code
function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

// Initial board state
function getInitialBoard() {
  return [
    ["r", "n", "b", "q", "k", "b", "n", "r"],
    ["p", "p", "p", "p", "p", "p", "p", "p"],
    [" ", " ", " ", " ", " ", " ", " ", " "],
    [" ", " ", " ", " ", " ", " ", " ", " "],
    [" ", " ", " ", " ", " ", " ", " ", " "],
    [" ", " ", " ", " ", " ", " ", " ", " "],
    ["P", "P", "P", "P", "P", "P", "P", "P"],
    ["R", "N", "B", "Q", "K", "B", "N", "R"],
  ];
}

io.on("connection", (socket) => {
  console.log("Player connected:", socket.id);

  let currentRoom = null;
  let playerColor = null;

  // Create a new room
  socket.on("create-room", (callback) => {
    const code = generateRoomCode();
    const room = {
      code,
      players: [{ id: socket.id, color: "white" }],
      board: getInitialBoard(),
      turn: "white",
      moveHistory: [],
      capturedWhite: [],
      capturedBlack: [],
      castlingRights: { K: true, Q: true, k: true, q: true },
      enPassantTarget: null,
      gameOver: false,
      result: null,
    };
    rooms.set(code, room);
    currentRoom = code;
    playerColor = "white";

    socket.join(code);
    console.log(`Room ${code} created by ${socket.id}`);

    callback({
      success: true,
      roomCode: code,
      color: "white",
    });
  });

  // Join an existing room
  socket.on("join-room", (roomCode, callback) => {
    const code = roomCode.toUpperCase();
    const room = rooms.get(code);

    if (!room) {
      callback({ success: false, error: "Room not found" });
      return;
    }

    if (room.players.length >= 2) {
      callback({ success: false, error: "Room is full" });
      return;
    }

    room.players.push({ id: socket.id, color: "black" });
    currentRoom = code;
    playerColor = "black";

    socket.join(code);
    console.log(`Player ${socket.id} joined room ${code}`);

    callback({
      success: true,
      roomCode: code,
      color: "black",
    });

    // Notify both players that game can start
    io.to(code).emit("game-start", {
      whitePlayer: room.players[0].id,
      blackPlayer: room.players[1].id,
    });
  });

  // Handle a move
  socket.on("make-move", (moveData) => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;

    // Verify it's this player's turn
    if (room.turn !== playerColor) {
      socket.emit("error-msg", "Not your turn!");
      return;
    }

    // Update room state
    room.board = moveData.board;
    room.turn = moveData.turn;
    room.moveHistory = moveData.moveHistory;
    room.capturedWhite = moveData.capturedWhite;
    room.capturedBlack = moveData.capturedBlack;
    room.castlingRights = moveData.castlingRights;
    room.enPassantTarget = moveData.enPassantTarget;
    room.lastMove = moveData.lastMove;

    if (moveData.gameOver) {
      room.gameOver = true;
      room.result = moveData.result;
    }

    // Broadcast move to all players in room
    io.to(currentRoom).emit("move-made", moveData);
  });

  // Handle promotion choice request
  socket.on("request-promotion", (data) => {
    if (!currentRoom) return;
    // Broadcast to opponent that promotion is pending
    socket.to(currentRoom).emit("promotion-pending", data);
  });

  socket.on("promotion-complete", (data) => {
    if (!currentRoom) return;
    io.to(currentRoom).emit("promotion-done", data);
  });

  // Handle game over (resign, checkmate, stalemate)
  socket.on("game-over", (data) => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (room) {
      room.gameOver = true;
      room.result = data.result;
    }
    io.to(currentRoom).emit("game-ended", data);
  });

  // Handle resign
  socket.on("resign", () => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (room) {
      room.gameOver = true;
      const winner = playerColor === "white" ? "Black" : "White";
      room.result = `${winner} wins by resignation`;
      io.to(currentRoom).emit("game-ended", {
        result: room.result,
        resigned: playerColor,
      });
    }
  });

  // Handle rematch request
  socket.on("request-rematch", () => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;

    room.rematchRequests = room.rematchRequests || [];
    room.rematchRequests.push(socket.id);

    if (room.rematchRequests.length >= 2) {
      // Both players want rematch - reset game
      room.board = getInitialBoard();
      room.turn = "white";
      room.moveHistory = [];
      room.capturedWhite = [];
      room.capturedBlack = [];
      room.castlingRights = { K: true, Q: true, k: true, q: true };
      room.enPassantTarget = null;
      room.gameOver = false;
      room.result = null;
      room.rematchRequests = [];
      room.lastMove = null;

      io.to(currentRoom).emit("rematch-started", {});
    } else {
      socket.to(currentRoom).emit("rematch-requested", {});
    }
  });

  // Handle chat messages
  socket.on("chat-message", (msg) => {
    if (!currentRoom) return;
    io.to(currentRoom).emit("chat-received", {
      sender: playerColor,
      message: msg,
    });
  });

  // Handle disconnect
  socket.on("disconnect", () => {
    console.log("Player disconnected:", socket.id);

    if (currentRoom) {
      const room = rooms.get(currentRoom);
      if (room) {
        // Notify other player
        socket.to(currentRoom).emit("opponent-disconnected", {});

        // If both players disconnected, clean up room after delay
        setTimeout(() => {
          const r = rooms.get(currentRoom);
          if (r && r.players.length < 2) {
            rooms.delete(currentRoom);
            console.log(`Room ${currentRoom} deleted`);
          }
        }, 60000); // Clean up after 1 minute
      }
    }
  });

  // Handle reconnection attempt
  socket.on("reconnect-to-room", (roomCode, callback) => {
    const code = roomCode.toUpperCase();
    const room = rooms.get(code);

    if (!room) {
      callback({ success: false, error: "Room no longer exists" });
      return;
    }

    currentRoom = code;
    // Find player's color
    const player = room.players.find((p) => p.id === socket.id);
    if (player) {
      playerColor = player.color;
    } else {
      // Player might have reconnected with new socket id
      // Try to find an empty slot
      playerColor = room.players.length === 1 ? "black" : "white";
    }

    socket.join(code);

    callback({
      success: true,
      roomCode: code,
      color: playerColor,
      gameState: {
        board: room.board,
        turn: room.turn,
        moveHistory: room.moveHistory,
        capturedWhite: room.capturedWhite,
        capturedBlack: room.capturedBlack,
        castlingRights: room.castlingRights,
        enPassantTarget: room.enPassantTarget,
        lastMove: room.lastMove,
        gameOver: room.gameOver,
        result: room.result,
      },
    });

    socket.to(code).emit("opponent-reconnected", {});
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n♔ Chess Server running on port ${PORT}`);
  console.log(`   Local:   http://localhost:${PORT}`);
  console.log(`   Network: http://0.0.0.0:${PORT}\n`);
});
