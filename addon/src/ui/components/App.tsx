import React from "react";
import { ConnectScreen } from "../screens/ConnectScreen";
import { GenerateScreen } from "../screens/GenerateScreen";
import { MapScreen } from "../screens/MapScreen";
import { ReviewScreen } from "../screens/ReviewScreen";
import { ShellActionsContext, ThemeProvider } from "../shared";
import { StoreProvider, useStore } from "../state";
import "./manifold.css";
import { StartOver } from "./StartOver";

/** Step flow: Connect → Map → Generate → Review. Start over is in the header on every step. */
function Screens() {
    const { screen } = useStore();
    let current: React.ReactNode = <ConnectScreen />;
    if (screen === "map") current = <MapScreen />;
    if (screen === "generate") current = <GenerateScreen />;
    if (screen === "review") current = <ReviewScreen />;
    return <ShellActionsContext.Provider value={<StartOver />}>{current}</ShellActionsContext.Provider>;
}

const App = () => (
    <ThemeProvider>
        <StoreProvider>
            <Screens />
        </StoreProvider>
    </ThemeProvider>
);

export default App;
