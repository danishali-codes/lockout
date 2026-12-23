import GameSetup from "./pages/GameSetup";
import GameHistory from "./pages/GameHistory";
import { BrowserRouter, Routes, Route, Navigate, useLocation, useParams, useSearchParams } from "react-router-dom";
import { readCohostCode } from "@/lib/room";
import { ThemeProvider } from "@/components/theme-provider";
import GameJoinPage from "./pages/GameJoinPage";
import GameHost from "./pages/GameHost";
import GameBoard from "./pages/GameBoard";
import BuzzerPage from "./pages/BuzzerPage";
import Login from "./pages/auth/Login";
import Register from "./pages/auth/Register";
import React, { useEffect, useState } from "react";
import pb from "@/pb";
import { ErrorBoundary, NotFound } from "@/components/ErrorBoundary";

function PrivateRoute({ children }: { children: React.ReactElement }) {
  const [isValid, setIsValid] = useState(() => pb.authStore.isValid);

  useEffect(() => {
    setIsValid(pb.authStore.isValid);
    return pb.authStore.onChange(() => {
      setIsValid(pb.authStore.isValid);
    });
  }, []);

  if (!isValid) {
    return <Navigate to="/login" replace />;
  }
  return children;
}

function HostRoute({ children }: { children: React.ReactElement }) {
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const { uniqueID } = useParams();
  // Co-hosts don't log in: their secret code (from the link's #cohost=...)
  // is checked by the server on every request.
  if (searchParams.get("cohost") || readCohostCode(uniqueID, location)) {
    return children;
  }
  return <PrivateRoute>{children}</PrivateRoute>;
}

function App() {
  return (
    <ErrorBoundary>
    <ThemeProvider defaultTheme="dark" storageKey="ui-theme">
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/register" element={<Register />} />
          <Route path="/" element={<PrivateRoute><GameSetup /></PrivateRoute>} />
          <Route path="/history" element={<PrivateRoute><GameHistory /></PrivateRoute>} />
          <Route path="/game" element={<GameJoinPage />} />
          <Route path="/game/:uniqueID" element={<BuzzerPage />} />
          <Route path="/game/:uniqueID/board" element={<GameBoard />} />
          <Route path="/game/:uniqueID/watch" element={<GameBoard watch />} />
          <Route path="/game/:uniqueID/host" element={<HostRoute><GameHost /></HostRoute>} />
          <Route path="/game/:uniqueID/solo" element={<PrivateRoute><GameHost solo /></PrivateRoute>} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </BrowserRouter>
    </ThemeProvider>
    </ErrorBoundary>
  );
}

export default App;
